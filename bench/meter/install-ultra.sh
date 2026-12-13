#!/bin/sh
# The metering proxy's root step on Ultra, for the operator to read and run as root. It starts nothing.
#
#   NODE=/path/to/node CHECKOUT=/path/to/invincible-agent sh bench/meter/install-ultra.sh
#   NODE=/path/to/node CHECKOUT=/root/meter-src COMMIT=<the commit archived> sh install-ultra.sh   (from a git archive)
#   ... TASK_NET_ADDR=172.31.242.1 sh install-ultra.sh   (also for TB2 task containers: after bench/meter.sh net)
#   ... TRAPS_PORT=38787 sh install-ultra.sh             (the traps runner's loopback port, the default; "" for none)
#
# What it does:
# - refuses a node binary that isn't root's all the way up (the file and every folder above it root's and writable by
#   no one else), so nothing can be swapped between the check and its use; node is checked before it is ever run;
# - refuses a checkout that isn't root's throughout: every folder above it, and every file and folder in it, root's
#   and writable by no one else. From a git checkout, the proxy's files must be as its commit has them; from a
#   `git archive` copy (no .git), COMMIT names the commit archived. /opt/invmeter/COMMIT records it;
# - installs that node and the proxy's code (three files from CHECKOUT) into /opt/invmeter, root's, so the process
#   that holds the keys runs nothing anyone else can change;
# - creates the invmeter system user, which owns nothing but what systemd gives the service at start
#   (/run/invmeter, /var/lib/invmeter);
# - writes the config root's (/etc/invmeter/meter.json, 0640 root:invmeter): invmeter reads it and can't change its
#   caps or upstreams, and root never writes into a folder invmeter owns. It listens on loopback (PORT, and TRAPS_PORT
#   for the traps runner) and, with TASK_NET_ADDR, on the host's address on the rig's task network too, which TB2 task
#   containers join;
# - installs invmeter.service from the text below, in this script (never from the checkout), with a LoadCredential
#   line for each key in /root/invincible-bench/keys/ that is there: systemd hands the keys to the service, so no copy
#   of them is made;
# - prints how to start and stop it, and how to see the day's spend.
# Safe to run again.
set -eu

NODE=${NODE:?NODE must name a node binary, 22.18 or later, owned by root all the way up}
CHECKOUT=${CHECKOUT:?CHECKOUT must name an Invincible-agent checkout, or a git archive of one, owned by root throughout}
COMMIT=${COMMIT:-}
TASK_NET_ADDR=${TASK_NET_ADDR:-}
PORT=${PORT:-8787}
TRAPS_PORT=${TRAPS_PORT-38787}
DAY_CAP=${DAY_CAP:-40}
KEYS=/root/invincible-bench/keys
OPT=/opt/invmeter
ETC=/etc/invmeter
UNIT=/etc/systemd/system/invmeter.service

# Where the proxy listens: loopback, and with TASK_NET_ADDR also the host's address on the rig's task network, which
# TB2 task containers join (bench/meter.sh net makes it; start invmeter after that, since the bind needs the address).
LISTEN="\"127.0.0.1:$PORT\""
if [ -n "$TASK_NET_ADDR" ]; then
  case "$TASK_NET_ADDR" in *[!0-9.]*) TASK_NET_ADDR="!$TASK_NET_ADDR" ;; esac
  printf '%s\n' "$TASK_NET_ADDR" | grep -Eqx '(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])){3}' \
    || { echo "TASK_NET_ADDR must be an IPv4 address (four numbers 0-255, with dots)" >&2; exit 1; }
  LISTEN="$LISTEN, \"$TASK_NET_ADDR:$PORT\""
fi
# The traps runner (bench/traps/paid/deepseek-aa.sh) runs as invbuild, which Ultra's egress filter
# (/etc/invapp-egress.nft) lets reach loopback TCP only on 32768-60999: PORT's 8787 refuses it, so it gets a port of
# its own in that range. Empty for none.
if [ -n "$TRAPS_PORT" ]; then
  case "$TRAPS_PORT" in *[!0-9]*) TRAPS_PORT=0 ;; esac
  { [ "$TRAPS_PORT" -ge 32768 ] && [ "$TRAPS_PORT" -le 60999 ]; } \
    || { echo "TRAPS_PORT must be a port in 32768-60999, the loopback ports the traps runner may reach" >&2; exit 1; }
  [ "$TRAPS_PORT" != "$PORT" ] || { echo "TRAPS_PORT must differ from PORT" >&2; exit 1; }
  LISTEN="$LISTEN, \"127.0.0.1:$TRAPS_PORT\""
fi

[ "$(id -u)" = 0 ] || { echo "run this as root" >&2; exit 1; }

# What root runs or installs must be root's all the way up: the file and every folder above it root's and writable by
# no one else, so no one can swap it between the check and its use. A file root owns in a folder others can write
# (/tmp, a user's home) is refused. Links are resolved first; a path that doesn't resolve stops the script.
root_only() {
  case "$1" in /*) ;; *) echo "$1 isn't an absolute path" >&2; return 1 ;; esac
  p=$1
  while :; do
    [ "$(stat -c %u "$p" 2> /dev/null)" = 0 ] || { echo "$p isn't root's (it must be, and every folder above it)" >&2; return 1; }
    case "$(stat -c %a "$p")" in *[2367]? | *[2367]) echo "$p can be written by its group or others" >&2; return 1 ;; esac
    [ "$p" = / ] && return 0
    p=$(dirname "$p")
  done
}
NODE=$(realpath "$NODE")
CHECKOUT=$(realpath "$CHECKOUT")
root_only "$NODE" || exit 1
root_only "$CHECKOUT" || exit 1
# Everything in the checkout as well: whoever could write any of it could change what root installs.
bad=$(find "$CHECKOUT" \( ! -user root -o \( ! -type l -perm /022 \) \) -print -quit)
[ -z "$bad" ] || { echo "$bad isn't root's, or its group or others can write it: the checkout must be root's throughout" >&2; exit 1; }
FILES="bench/meter/proxy.ts src/providers/models.ts src/providers/credentials.ts"
for f in $FILES; do
  [ -f "$CHECKOUT/$f" ] || { echo "$CHECKOUT has no $f" >&2; exit 1; }
  root_only "$CHECKOUT/$f" || exit 1
done
if [ -e "$CHECKOUT/.git" ]; then
  # git refuses a repository root doesn't own (safe.directory), so it reads no one else's config here.
  commit=$(git -C "$CHECKOUT" rev-parse HEAD) || { echo "git can't read $CHECKOUT's commit" >&2; exit 1; }
  # shellcheck disable=SC2086 # FILES: paths without spaces
  git -C "$CHECKOUT" diff --quiet "$commit" -- $FILES \
    || { echo "$CHECKOUT's proxy files differ from its commit $commit (or git can't compare them): install a commit as it is" >&2; exit 1; }
  [ -z "$COMMIT" ] || [ "$COMMIT" = "$commit" ] || { echo "$CHECKOUT is at $commit, not COMMIT=$COMMIT" >&2; exit 1; }
else
  # A git archive: no .git to read, so the operator names the commit it was archived from.
  case "$COMMIT" in "" | *[!0-9a-f]*) echo "$CHECKOUT isn't a git checkout: set COMMIT to the full commit it was archived from" >&2; exit 1 ;; esac
  [ ${#COMMIT} -eq 40 ] || { echo "COMMIT must be a full 40-character commit, not $COMMIT" >&2; exit 1; }
  commit=$COMMIT
fi

"$NODE" -e 'const [a, b] = process.versions.node.split(".").map(Number); if (a < 22 || (a === 22 && b < 18)) process.exit(1)' \
  || { echo "$NODE is older than 22.18" >&2; exit 1; }

id -u invmeter > /dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin invmeter

install -d -o root -g root -m 0755 "$OPT" "$OPT/bin" "$OPT/app" "$OPT/app/bench" "$OPT/app/bench/meter" "$OPT/app/src" "$OPT/app/src/providers"
install -o root -g root -m 0755 "$NODE" "$OPT/bin/node"
install -o root -g root -m 0644 "$CHECKOUT/bench/meter/proxy.ts" "$OPT/app/bench/meter/proxy.ts"
install -o root -g root -m 0644 "$CHECKOUT/src/providers/models.ts" "$OPT/app/src/providers/models.ts"
install -o root -g root -m 0644 "$CHECKOUT/src/providers/credentials.ts" "$OPT/app/src/providers/credentials.ts"
printf '{"type": "module"}\n' > "$OPT/app/package.json"
chmod 0644 "$OPT/app/package.json"
printf '%s\n' "$commit" > "$OPT/COMMIT"
chmod 0644 "$OPT/COMMIT"

# The upstreams whose keys are there. imageTokens is the most one image costs there, from each provider's documents:
# Anthropic's high-resolution tier (4,784) and Gemini 4's ultra_high media resolution (2,240); none on DeepSeek.
have() { [ -f "$KEYS/$1" ]; }
ups=""
add() { ups="${ups:+$ups,}$1"; }
have deepseek && add '"deepseek": {"baseUrl": "https://api.deepseek.com", "format": "openai", "credential": "deepseek", "models": ["deepseek-flash"], "imageTokens": 0}'
# DeepSeek's Anthropic-format endpoint, with the same key: Claude Code's runs (client claude-code) alone. Usage shapes
# recorded until its counts are checked against the account.
have deepseek && add '"deepseek-anthropic": {"baseUrl": "https://api.deepseek.com/anthropic", "format": "anthropic", "credential": "deepseek", "models": ["deepseek-flash"], "recordUsageShape": true, "imageTokens": 0}'
have gemini && add '"gemini": {"baseUrl": "https://generativelanguage.googleapis.com/v1beta/openai", "format": "openai", "credential": "gemini", "models": ["models/gemini-4-neon", "gemini-4-neon"], "recordUsageShape": true, "reasoningApart": true, "thinkingAllowance": 65536, "imageTokens": 2240}'
have anthropic && add '"anthropic": {"baseUrl": "https://api.anthropic.com", "format": "anthropic", "credential": "anthropic", "models": ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"], "imageTokens": 4784}'
[ -n "$ups" ] || { echo "no keys in $KEYS: nothing to configure" >&2; exit 1; }

install -d -o root -g invmeter -m 0750 "$ETC"
tmp=$(mktemp "$ETC/.meter.json.XXXXXX")
cat > "$tmp" <<EOF
{
  "listen": [$LISTEN],
  "control": "/run/invmeter/control.sock",
  "stateDir": "/var/lib/invmeter",
  "dayCapUsd": $DAY_CAP,
  "maxInFlight": 8,
  "hardened": true,
  "upstreams": {$ups}
}
EOF
chown root:invmeter "$tmp"
chmod 0640 "$tmp"
mv -f "$tmp" "$ETC/meter.json"

# The unit, from the text here: never from the checkout. A LoadCredential line only for the keys that are there.
tmp=$(mktemp /etc/systemd/system/.invmeter.service.XXXXXX)
{
  cat <<'UNIT'
# The metering proxy for paid eval runs (bench/meter), written by install-ultra.sh; start and stop it with systemctl.
# Its code, node and config are root's (/opt/invmeter, /etc/invmeter): it checks so at start (hardened).
[Unit]
Description=Invincible-agent metering proxy (paid eval runs)
# After docker too, whose task network may hold one of its listen addresses: ordering only, docker isn't pulled in.
After=network-online.target docker.service
Wants=network-online.target

[Service]
# Ready once it answers (proxy.ts startAndNotify): systemctl start and restart wait for that. systemd-notify is its child.
Type=notify
NotifyAccess=all
TimeoutStartSec=60
User=invmeter
Group=invmeter
ExecStart=/opt/invmeter/bin/node /opt/invmeter/app/bench/meter/proxy.ts --config /etc/invmeter/meter.json
# The keys, read by systemd from root's own files; the proxy sees them only in $CREDENTIALS_DIRECTORY.
UNIT
  for k in deepseek gemini anthropic; do have "$k" && printf 'LoadCredential=%s:%s/%s\n' "$k" "$KEYS" "$k"; done
  cat <<'UNIT'
# /run/invmeter (the control socket: root and invmeter only) and /var/lib/invmeter (the ledger and logs).
RuntimeDirectory=invmeter
RuntimeDirectoryMode=0700
StateDirectory=invmeter
StateDirectoryMode=0700
ReadWritePaths=/var/lib/invmeter
UMask=0077
# Memory: 8 requests in flight at most, each body 6 MB at most (parsed, some hundreds of MB), and their replies, under
# this; never the host's.
MemoryMax=1G
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
RemoveIPC=yes
CapabilityBoundingSet=
AmbientCapabilities=
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
SystemCallArchitectures=native
Restart=no

[Install]
WantedBy=multi-user.target
UNIT
} > "$tmp"
grep -q '^LoadCredential=' "$tmp" || { rm -f "$tmp"; echo "the unit has no keys" >&2; exit 1; }
chmod 0644 "$tmp"
mv -f "$tmp" "$UNIT"
systemctl daemon-reload

echo "installed at $(cat "$OPT/COMMIT"); upstreams: $(echo "$ups" | grep -o '"[a-z]*": {"baseUrl' | cut -d'"' -f2 | tr '\n' ' ')"
echo "listening on: $LISTEN"
[ -z "$TASK_NET_ADDR" ] || echo "$TASK_NET_ADDR must exist before invmeter starts: run bench/meter.sh net first"
cat <<EOF

To start it in a paid window, and stop it afterwards:
  systemctl start invmeter
  systemctl stop invmeter
Runs are opened and closed by root alone, on its control socket:
  curl -s --unix-socket /run/invmeter/control.sock -X POST -d '{"run": "<name>", "capUsd": <cap>}' http://meter/runs
  curl -s --unix-socket /run/invmeter/control.sock -X DELETE http://meter/runs/<token>
  curl -s --unix-socket /run/invmeter/control.sock http://meter/runs
  curl -s --unix-socket /run/invmeter/control.sock http://meter/status
Its records: /var/lib/invmeter/ledger.jsonl, requests.jsonl, usage-shapes.jsonl (Gemini's usage fields, to check).
EOF
