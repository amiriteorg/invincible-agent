#!/bin/sh
# The metering proxy's root step on Ultra, for the operator to read and run as root. It starts nothing.
#
#   NODE=/path/to/node CHECKOUT=/path/to/invincible-agent sh bench/meter/install-ultra.sh
#
# What it does:
# - refuses a node binary, or a checkout, that isn't root's all the way up: the file and every folder above it must
#   be root's and writable by no one else, so nothing can be swapped between the check and its use (node is checked
#   before it is ever run). It also refuses proxy files the checkout has changed since its commit, so the installed
#   COMMIT names exactly what runs;
# - installs that node and the proxy's code (three files from CHECKOUT) into /opt/invmeter, root's, so the process
#   that holds the keys runs nothing anyone else can change;
# - creates the invmeter system user, which owns nothing but what systemd gives the service at start
#   (/run/invmeter, /var/lib/invmeter);
# - writes the config root's (/etc/invmeter/meter.json, 0640 root:invmeter): invmeter reads it and can't change its
#   caps or upstreams, and root never writes into a folder invmeter owns;
# - installs invmeter.service, with a LoadCredential line for each key in /root/invincible-bench/keys/ that is
#   there: systemd hands the keys to the service, so no copy of them is made;
# - prints how to start and stop it, and how to see the day's spend.
# Safe to run again.
set -eu

NODE=${NODE:?NODE must name a node binary, 22.18 or later, owned by root all the way up}
CHECKOUT=${CHECKOUT:?CHECKOUT must name an Invincible-agent checkout with bench/meter/proxy.ts, owned by root all the way up}
PORT=${PORT:-8787}
DAY_CAP=${DAY_CAP:-40}
KEYS=/root/invincible-bench/keys
OPT=/opt/invmeter
ETC=/etc/invmeter
UNIT=/etc/systemd/system/invmeter.service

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
FILES="bench/meter/proxy.ts bench/meter/invmeter.service src/providers/models.ts src/providers/credentials.ts"
root_only "$NODE" || exit 1
for f in $FILES; do
  [ -f "$CHECKOUT/$f" ] || { echo "$CHECKOUT has no $f" >&2; exit 1; }
  root_only "$CHECKOUT/$f" || exit 1
done
# git refuses a repository root doesn't own (safe.directory), so it reads no one else's config here.
commit=$(git -C "$CHECKOUT" rev-parse HEAD) || { echo "git can't read $CHECKOUT's commit" >&2; exit 1; }
# shellcheck disable=SC2086 # FILES: paths without spaces
git -C "$CHECKOUT" diff --quiet "$commit" -- $FILES \
  || { echo "$CHECKOUT's proxy files differ from its commit $commit (or git can't compare them): install a commit as it is" >&2; exit 1; }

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

# The upstreams whose keys are there.
have() { [ -f "$KEYS/$1" ]; }
ups=""
add() { ups="${ups:+$ups,}$1"; }
have deepseek && add '"deepseek": {"baseUrl": "https://api.deepseek.com", "format": "openai", "credential": "deepseek", "models": ["deepseek-flash"]}'
have gemini && add '"gemini": {"baseUrl": "https://generativelanguage.googleapis.com/v1beta/openai", "format": "openai", "credential": "gemini", "models": ["models/gemini-4-neon", "gemini-4-neon"], "recordUsageShape": true, "reasoningApart": true}'
have anthropic && add '"anthropic": {"baseUrl": "https://api.anthropic.com", "format": "anthropic", "credential": "anthropic", "models": ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]}'
[ -n "$ups" ] || { echo "no keys in $KEYS: nothing to configure" >&2; exit 1; }

install -d -o root -g invmeter -m 0750 "$ETC"
tmp=$(mktemp "$ETC/.meter.json.XXXXXX")
cat > "$tmp" <<EOF
{
  "listen": ["127.0.0.1:$PORT"],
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

# The unit, with a LoadCredential line only for the keys that are there.
tmp=$(mktemp /etc/systemd/system/.invmeter.service.XXXXXX)
grep -v '^LoadCredential=' "$CHECKOUT/bench/meter/invmeter.service" | while IFS= read -r line; do
  printf '%s\n' "$line"
  if [ "$line" = "# The keys, read by systemd from root's own files; the proxy sees them only in \$CREDENTIALS_DIRECTORY." ]; then
    for k in deepseek gemini anthropic; do have "$k" && printf 'LoadCredential=%s:%s/%s\n' "$k" "$KEYS" "$k"; done
  fi
done > "$tmp"
grep -q '^LoadCredential=' "$tmp" || { rm -f "$tmp"; echo "the unit has no keys" >&2; exit 1; }
chmod 0644 "$tmp"
mv -f "$tmp" "$UNIT"
systemctl daemon-reload

echo "installed at $(cat "$OPT/COMMIT"); upstreams: $(echo "$ups" | grep -o '"[a-z]*": {"baseUrl' | cut -d'"' -f2 | tr '\n' ' ')"
cat <<EOF

To start it in a paid window, and stop it afterwards:
  systemctl start invmeter
  systemctl stop invmeter
Runs are opened and closed by root alone, on its control socket:
  curl -s --unix-socket /run/invmeter/control.sock -X POST -d '{"run": "<name>", "capUsd": <cap>}' http://meter/runs
  curl -s --unix-socket /run/invmeter/control.sock -X DELETE http://meter/runs/<token>
  curl -s --unix-socket /run/invmeter/control.sock http://meter/status
Its records: /var/lib/invmeter/ledger.jsonl, requests.jsonl, usage-shapes.jsonl (Gemini's usage fields, to check).
EOF
