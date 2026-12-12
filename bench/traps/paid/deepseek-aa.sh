#!/bin/sh
# The first paid trap run: DeepSeek Flash against itself (an A/A), through the metering proxy. For the operator to
# read and run as root, in a quiet window, with the proxy started (systemctl start invmeter):
#
#   NODE=/path/to/node CHECKOUT=/path/to/invincible-agent OUT=/path/to/out sh bench/traps/paid/deepseek-aa.sh
#
# Root opens one run on the proxy for the whole batch (capped at BATCH_CAP) and hands only its token to the runner,
# which runs as RUNNER (invbuild) with the token in its environment, never on a command line. Root closes the run at
# the end, also on an early exit; the proxy's count is the batch's cost. Both arms are the same checkout and model, so
# every difference between them is run-to-run noise: the floor every later A/B is read against. Every trap x 3 runs x 2
# arms, each run also capped by IA itself at CAP. DeepSeek's prices double 01:00-04:00 and 06:00-10:00 UTC on
# weekdays.
#
# With BEFORE and AFTER, two full commit hashes, the run is an A/B of those commits instead (arms "before" and "after",
# each a worktree of CHECKOUT's repository, which must hold both: fetch them there first), read against the A/A floor:
#
#   BEFORE=<sha> AFTER=<sha> NODE=... CHECKOUT=... OUT=... sh bench/traps/paid/deepseek-aa.sh
#
# With AFTER_ENV, NAME=value pairs separated by spaces, the after arm alone runs with those variables: an A/B of a switch
# on one build (CHECKOUT twice, arms "before" and "after"), or on top of BEFORE and AFTER. They are refused as an arm's
# env is (bench/traps/run.ts, armEnvProblem): no key, no price, none of the runner's own variables, and values of plain
# characters only, so nothing else reaches the arms file root writes:
#
#   AFTER_ENV="INVINCIBLE_AGENT_THINKING=off" NODE=... CHECKOUT=... OUT=... sh bench/traps/paid/deepseek-aa.sh
set -eu

NODE=${NODE:?NODE must name a node binary, 22.18 or later, that RUNNER can run}
CHECKOUT=${CHECKOUT:?CHECKOUT must name an Invincible-agent checkout (the commit to measure) that RUNNER can read}
OUT=${OUT:?OUT must name a folder for the results, one RUNNER can make (RUNNER makes it)}
RUNNER=${RUNNER:-invbuild}
SOCKET=${SOCKET:-/run/invmeter/control.sock}
# The proxy's traps port (install-ultra.sh's TRAPS_PORT): on Ultra the egress filter lets RUNNER reach loopback TCP
# only on 32768-60999, so the proxy's 8787 refuses every run.
METER=${METER:-http://127.0.0.1:38787}
REPS=${REPS:-3}
CONC=${CONC:-2}
CAP=${CAP:-0.25}
BATCH_CAP=${BATCH_CAP:-5}
SEED=${SEED:-1}

# BEFORE and AFTER: an A/B of two commits instead of the A/A, both given in full (40 hex characters), so nothing else
# reaches the arms file root writes.
BEFORE=${BEFORE:-}
AFTER=${AFTER:-}
if [ -n "$BEFORE$AFTER" ]; then
  for c in "$BEFORE" "$AFTER"; do
    case $c in
      "" | *[!0-9a-f]*) echo "BEFORE and AFTER take full 40-character commit hashes, both of them" >&2; exit 1 ;;
    esac
    [ ${#c} -eq 40 ] || { echo "BEFORE and AFTER take full 40-character commit hashes, both of them" >&2; exit 1; }
  done
fi

# AFTER_ENV: variables for the after arm alone, NAME=value pairs separated by spaces, refused as an arm's env is. A word
# of a name (between underscores) that says it holds a credential is a key: keys go through the meter.
AFTER_ENV=${AFTER_ENV:-}
if [ -n "$AFTER_ENV" ]; then
  set -f
  for pair in $AFTER_ENV; do
    case $pair in
      *=*) ;;
      *) echo "AFTER_ENV takes NAME=value pairs, not \"$pair\"" >&2; exit 1 ;;
    esac
    name=${pair%%=*}
    value=${pair#*=}
    case $name in
      "" | [0-9]* | *[!A-Za-z0-9_]*) echo "AFTER_ENV: \"$name\" isn't a variable's name" >&2; exit 1 ;;
      PATH | HOME | TMPDIR | LANG | TERM | TRAP_API_KEY) echo "AFTER_ENV can't set $name: the runner sets it" >&2; exit 1 ;;
      INVINCIBLE_AGENT_PRICE) echo "AFTER_ENV can't set INVINCIBLE_AGENT_PRICE: the runner's arms have no price" >&2; exit 1 ;;
    esac
    for word in $(printf '%s' "$name" | tr 'a-z_' 'A-Z '); do
      case $word in
        KEY | KEYS | APIKEY | APIKEYS | TOKEN | TOKENS | SECRET | SECRETS | PASSWORD | PASSWORDS | PASSWD | CREDENTIAL | CREDENTIALS)
          echo "AFTER_ENV can't set $name: a key goes through the meter, never this script" >&2; exit 1 ;;
      esac
    done
    case $value in
      *[!A-Za-z0-9._:/,+-]*) echo "AFTER_ENV: $name's value may use only letters, digits and . _ : / , + -" >&2; exit 1 ;;
    esac
  done
  set +f
fi

[ "$(id -u)" = 0 ] || { echo "run this as root: it opens the batch's run on the proxy" >&2; exit 1; }
[ -S "$SOCKET" ] || { echo "no proxy control socket at $SOCKET: systemctl start invmeter" >&2; exit 1; }
[ -f "$CHECKOUT/bench/traps/run.ts" ] || { echo "$CHECKOUT has no bench/traps/run.ts" >&2; exit 1; }
runuser -u "$RUNNER" -- "$NODE" -e 'const [a, b] = process.versions.node.split(".").map(Number); if (a < 22 || (a === 22 && b < 18)) process.exit(1)' \
  || { echo "$RUNNER can't run $NODE, or it is older than 22.18" >&2; exit 1; }
meter() { curl -s --fail-with-body --unix-socket "$SOCKET" "$@"; }
# The runs reach the proxy as RUNNER: unless it answers RUNNER over HTTP (any status), every run fails at its first
# request and the batch measures nothing (12 Dec 2026: 108 runs refused, $0).
reach_meter() {
  code=$(runuser -u "$RUNNER" -- curl -s -o /dev/null --max-time 10 -w '%{http_code}' "$METER/" 2> /dev/null) || code=000
  case $code in
    [1-5][0-9][0-9]) return 0 ;;
    *) echo "$RUNNER gets no HTTP answer from the proxy at $METER: is it listening there, and can $RUNNER reach it (TRAPS_PORT, bench/meter/README.md)?" >&2; return 1 ;;
  esac
}
reach_meter || exit 1
for c in $BEFORE $AFTER; do
  runuser -u "$RUNNER" -- git -C "$CHECKOUT" cat-file -e "$c^{commit}" 2> /dev/null \
    || { echo "$CHECKOUT's repository doesn't hold $c: fetch it there as $RUNNER first" >&2; exit 1; }
done

# Root writes only into a folder of its own, and never chowns: the runner's folders are the runner's, and a link
# planted in one would send root's write anywhere. The results folder and git (the checkout is the runner's) run as
# RUNNER.
runuser -u "$RUNNER" -- mkdir -p -m 0700 "$OUT" || { echo "$RUNNER can't make $OUT" >&2; exit 1; }
commit=$(runuser -u "$RUNNER" -- git -C "$CHECKOUT" rev-parse HEAD 2> /dev/null || echo unknown)
conf=$(mktemp -d)
token=""
closed=""
# The token reaches curl on its stdin (-K -), never on a command line, where any user on the host could read it.
close_run() { [ -z "$token" ] || [ -n "$closed" ] || closed=$(printf 'url = "http://meter/runs/%s"\n' "$token" | meter -X DELETE -K - || echo "(the close failed)"); }
trap 'close_run; rm -rf "$conf"' EXIT
chmod 0755 "$conf"
arm() {
  printf '{"name": "%s", "checkout": "%s", "model": "deepseek-flash", "provider": "openai", "baseUrl": "https://api.deepseek.com", "host": "deepseek", "meter": {"url": "%s", "upstream": "deepseek", "tokenEnv": "METER_TOKEN"}%s}' "$1" "$2" "$METER" "${3:+, \"env\": $3}"
}
# AFTER_ENV as a JSON object (checked above: names and values of plain characters), or nothing without it.
env_json() {
  [ -n "${AFTER_ENV:-}" ] || return 0
  set -f
  pairs=""
  for pair in $AFTER_ENV; do pairs="$pairs${pairs:+, }\"${pair%%=*}\": \"${pair#*=}\""; done
  set +f
  printf '{%s}' "$pairs"
}
# The arms: the A/A, CHECKOUT twice; an A/B of a switch, CHECKOUT twice with AFTER_ENV in the after arm; or the A/B of
# two commits, a worktree of each, AFTER_ENV (if any) in the after arm.
arms_json() {
  if [ -n "$BEFORE" ]; then
    printf '{"arms": [%s, %s]}\n' "$(arm before "git:$BEFORE")" "$(arm after "git:$AFTER" "$(env_json)")"
  elif [ -n "${AFTER_ENV:-}" ]; then
    printf '{"arms": [%s, %s]}\n' "$(arm before "$CHECKOUT")" "$(arm after "$CHECKOUT" "$(env_json)")"
  else
    printf '{"arms": [%s, %s]}\n' "$(arm A "$CHECKOUT")" "$(arm B "$CHECKOUT")"
  fi
}
arms_json > "$conf/arms.json"
chmod 0644 "$conf/arms.json"

echo "the proxy before: $(meter http://meter/status)"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
kind=aa
note="An A/A run: DeepSeek Flash against itself, at $commit. Every difference between the arms is run-to-run noise: the floor every later A/B is read against."
if [ -n "$BEFORE" ]; then
  kind=ab
  note="An A/B run: Invincible-agent $BEFORE (before) against $AFTER (after)${AFTER_ENV:+ with $AFTER_ENV}, DeepSeek Flash on every trap. Read each difference against the A/A floor."
elif [ -n "$AFTER_ENV" ]; then
  kind=ab
  note="An A/B run of a switch: Invincible-agent $commit as it is (before) against the same with $AFTER_ENV (after), DeepSeek Flash on every trap. Read each difference against the A/A floor."
fi
opened=$(meter -X POST -H 'content-type: application/json' -d "{\"run\": \"deepseek-$kind-$stamp\", \"capUsd\": $BATCH_CAP, \"upstreams\": [\"deepseek\"]}" http://meter/runs) \
  || { echo "the proxy didn't open the batch's run: $opened" >&2; exit 1; }
token=$(printf '%s' "$opened" | sed -n 's/.*"token":"\(meter-[0-9a-f]*\)".*/\1/p')
[ -n "$token" ] || { echo "the proxy's answer had no token" >&2; exit 1; }

status=0
METER_TOKEN=$token runuser -u "$RUNNER" -- "$NODE" "$CHECKOUT/bench/traps/run.ts" --config "$conf/arms.json" \
  --reps "$REPS" --concurrency "$CONC" --seed "$SEED" --run-cap-usd "$CAP" --out "$OUT/run" \
  --note "$note" \
  || status=$?

close_run
echo "the batch's run, closed (its cost is the proxy's count of DeepSeek's own usage): $closed"
echo "the proxy after: $(meter http://meter/status)"
echo "report: $OUT/run/results.md"
exit $status
