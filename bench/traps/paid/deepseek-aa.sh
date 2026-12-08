#!/bin/sh
# The first paid trap run: DeepSeek Flash against itself (an A/A), through the metering proxy. For the operator to
# read and run as the runner's user (invbuild), in a quiet window, once the proxy is installed and started
# (bench/meter/install-ultra.sh prints how):
#
#   runuser -u invbuild -- env NODE=/path/to/node CHECKOUT=/path/to/invincible-agent OUT=/path/to/out \
#     sh /path/to/invincible-agent/bench/traps/paid/deepseek-aa.sh
#
# Both arms are the same checkout and model, so every difference between them is run-to-run noise: the floor every
# later A/B is read against. 13 traps x 3 runs x 2 arms = 78 runs. Each run is capped at CAP (IA's --max-budget-usd,
# reserved at the proxy against the day's cap). The proxy holds the key; nothing here reads one. DeepSeek's prices
# double 01:00-04:00 and 06:00-10:00 UTC on weekdays.
set -eu

NODE=${NODE:?NODE must name a node binary, 22.18 or later}
CHECKOUT=${CHECKOUT:?CHECKOUT must name an Invincible-agent checkout (the commit to measure)}
OUT=${OUT:?OUT must name a folder for the results}
SOCKET=${SOCKET:-/run/invmeter/control.sock}
METER=${METER:-http://127.0.0.1:8787}
REPS=${REPS:-3}
CONC=${CONC:-2}
CAP=${CAP:-0.25}
SEED=${SEED:-1}

[ -f "$CHECKOUT/bench/traps/run.ts" ] || { echo "$CHECKOUT has no bench/traps/run.ts" >&2; exit 1; }
[ -S "$SOCKET" ] || { echo "no proxy control socket at $SOCKET: install and start the proxy first" >&2; exit 1; }
"$NODE" -e 'const [a, b] = process.versions.node.split(".").map(Number); if (a < 22 || (a === 22 && b < 18)) process.exit(1)' \
  || { echo "$NODE is older than 22.18" >&2; exit 1; }
before=$(curl -s --unix-socket "$SOCKET" http://meter/status) || { echo "the proxy doesn't answer on $SOCKET" >&2; exit 1; }
echo "the proxy before: $before"

mkdir -p "$OUT"
commit=$(git -C "$CHECKOUT" rev-parse HEAD 2> /dev/null || echo unknown)
arm() {
  printf '{"name": "%s", "checkout": "%s", "model": "deepseek-flash", "provider": "openai", "baseUrl": "https://api.deepseek.com", "host": "deepseek", "meter": {"socket": "%s", "url": "%s", "upstream": "deepseek"}}' "$1" "$CHECKOUT" "$SOCKET" "$METER"
}
printf '{"arms": [%s, %s]}\n' "$(arm A)" "$(arm B)" > "$OUT/arms.json"

status=0
"$NODE" "$CHECKOUT/bench/traps/run.ts" --config "$OUT/arms.json" --reps "$REPS" --concurrency "$CONC" --seed "$SEED" \
  --run-cap-usd "$CAP" --out "$OUT/run" \
  --note "An A/A run: DeepSeek Flash against itself, at $commit. Every difference between the arms is run-to-run noise: the floor every later A/B is read against." \
  || status=$?

echo "the proxy after: $(curl -s --unix-socket "$SOCKET" http://meter/status)"
echo "report: $OUT/run/results.md"
exit $status
