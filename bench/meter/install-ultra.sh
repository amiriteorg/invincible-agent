#!/bin/sh
# The metering proxy's root step on Ultra, for the operator to read and run as root. It starts nothing.
#
#   NODE=/path/to/node CHECKOUT=/path/to/invincible-agent sh bench/meter/install-ultra.sh
#
# It creates the invmeter system user, copies the keys named in KEYS from /root/invincible-bench/keys/ as 0600 files
# invmeter owns, makes the control socket's folder (only the runner's group may enter it; setgid, so the socket the
# proxy makes there belongs to that group), writes the proxy's config, checks that invmeter can run NODE on the
# proxy, and prints the commands that start and stop it in a paid window. Safe to run again.
set -eu

KEYS=${KEYS:-"deepseek gemini gemini-2 anthropic"}
RUNNER_GROUP=${RUNNER_GROUP:-invbuild}
PORT=${PORT:-8787}
DAY_CAP=${DAY_CAP:-40}
NODE=${NODE:?NODE must name a node binary, 22.18 or later, that invmeter can run}
CHECKOUT=${CHECKOUT:?CHECKOUT must name an Invincible-agent checkout with bench/meter/proxy.ts}
SRC=/root/invincible-bench/keys
HOME_DIR=/var/lib/invmeter
RUN_DIR=/run/invmeter

[ "$(id -u)" = 0 ] || { echo "run this as root" >&2; exit 1; }
getent group "$RUNNER_GROUP" > /dev/null || { echo "no group $RUNNER_GROUP" >&2; exit 1; }
[ -f "$CHECKOUT/bench/meter/proxy.ts" ] || { echo "$CHECKOUT has no bench/meter/proxy.ts" >&2; exit 1; }

id -u invmeter > /dev/null 2>&1 || useradd --system --home-dir "$HOME_DIR" --no-create-home --shell /usr/sbin/nologin invmeter
install -d -o invmeter -g invmeter -m 700 "$HOME_DIR" "$HOME_DIR/keys" "$HOME_DIR/state"
install -d -o invmeter -g "$RUNNER_GROUP" -m 2750 "$RUN_DIR"

have=""
for k in $KEYS; do
  if [ -f "$SRC/$k" ]; then
    install -o invmeter -g invmeter -m 600 "$SRC/$k" "$HOME_DIR/keys/$k"
    have="$have $k"
  else
    echo "no $SRC/$k: left out"
  fi
done
echo "keys copied for invmeter:${have:- none}"

# The upstreams whose keys are there; Gemini's spare only with Gemini's own.
has() { case " $have " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }
ups=""
add() { ups="${ups:+$ups,}$1"; }
has deepseek && add "\"deepseek\": {\"baseUrl\": \"https://api.deepseek.com\", \"format\": \"openai\", \"keyFile\": \"$HOME_DIR/keys/deepseek\"}"
if has gemini; then
  spare=""
  has gemini-2 && spare=", \"spareKeyFile\": \"$HOME_DIR/keys/gemini-2\""
  add "\"gemini\": {\"baseUrl\": \"https://generativelanguage.googleapis.com/v1beta/openai\", \"format\": \"openai\", \"keyFile\": \"$HOME_DIR/keys/gemini\"$spare}"
fi
has anthropic && add "\"anthropic\": {\"baseUrl\": \"https://api.anthropic.com\", \"format\": \"anthropic\", \"keyFile\": \"$HOME_DIR/keys/anthropic\"}"
[ -n "$ups" ] || { echo "no keys: nothing to configure" >&2; exit 1; }

umask 077
cat > "$HOME_DIR/meter.json" <<EOF
{
  "listen": ["127.0.0.1:$PORT"],
  "control": "$RUN_DIR/control.sock",
  "stateDir": "$HOME_DIR/state",
  "dayCapUsd": $DAY_CAP,
  "upstreams": {$ups},
  "prices": {
    "gemini-4-neon": {"input": 3, "output": 15, "cacheRead": 0.15},
    "models/gemini-4-neon": {"input": 3, "output": 15, "cacheRead": 0.15}
  }
}
EOF
chown invmeter:invmeter "$HOME_DIR/meter.json"
chmod 600 "$HOME_DIR/meter.json"

runuser -u invmeter -- "$NODE" --version > /dev/null || { echo "invmeter can't run $NODE" >&2; exit 1; }
runuser -u invmeter -- test -r "$CHECKOUT/bench/meter/proxy.ts" || { echo "invmeter can't read $CHECKOUT/bench/meter/proxy.ts" >&2; exit 1; }
echo "node for invmeter: $(runuser -u invmeter -- "$NODE" --version)"

cat <<EOF

Installed. In a paid window, start the proxy (as root; it runs as invmeter):
  install -d -o invmeter -g $RUNNER_GROUP -m 2750 $RUN_DIR
  runuser -u invmeter -- sh -c 'nohup "$NODE" "$CHECKOUT/bench/meter/proxy.ts" --config $HOME_DIR/meter.json >> $HOME_DIR/state/proxy.log 2>&1 & echo \$! > $RUN_DIR/proxy.pid'
and stop it afterwards:
  kill "\$(cat $RUN_DIR/proxy.pid)"
Its records: $HOME_DIR/state/ledger.jsonl and requests.jsonl; the day's spend: curl --unix-socket $RUN_DIR/control.sock http://meter/status
EOF
