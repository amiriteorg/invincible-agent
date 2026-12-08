#!/usr/bin/env bash
# Paid runs through the metering proxy (invmeter.service; bench/meter/ in the repository): the rig's
# side. Run as root on the rig host.
#
#   bench/meter.sh net      make the meter network, once, before `systemctl start invmeter`
#   bench/meter.sh check    prove the route: the network, the proxy on it, reached from a container
#                           by each provider's hostname; no token, no spend
#   bench/meter.sh run --cap USD --label NAME <model> [bench/run.sh options]
#                           one batch: open a run on the proxy with this cap, run Invincible-agent on
#                           <model> through it, close the run
#
# The network (invbench-meter-net, 172.31.242.0/24, the host at 172.31.242.1) is the rig's and stays.
# invmeter listens on the host's address on it (172.31.242.1:8787: its install step's
# TASK_NET_ADDR), so the network must exist before invmeter starts, and must not be removed while
# invmeter runs. Task containers join it (compose/meter.yaml). In them the model providers'
# hostnames resolve to the proxy, so Invincible-agent's base URL keeps the provider's host
# (invbench/model_route.py).
#
# run:
#   - It checks the route first. Then it opens one run for the batch on the proxy's control socket
#     (root's alone; INVBENCH_METER_CONTROL, default /run/invmeter/control.sock), with --cap as the
#     run's cap and the model's upstream as the only one the run may use.
#   - Only the run's token goes on, in bench/run.sh's environment, and from there to the task
#     containers as the agent's key. Never a provider key; never on a command line; never printed or
#     written down.
#   - While the batch runs, this script asks the proxy about its run every 30 s (GET /runs on the
#     control socket; INVBENCH_METER_POLL_SEC). The batch is stopped (below) once the proxy has:
#     stopped the run; refused one of its requests for the run's cap or the day's; or dropped the run
#     (a restart). The trials left could only fail at their first request.
#   - The run is closed when the batch ends, however it ends. The proxy's count (requests, spend) goes
#     into the job's meter-run.json and its summary.
#   - Models: deepseek/deepseek-flash, gemini/models/gemini-4-neon, anthropic/claude-opus-5-5 (or
#     another the proxy lists for that upstream).
#   - Options after the model go to bench/run.sh, e.g. --task NAME (repeatable) or --concurrency C.
#     The job is named as compare.sh names its jobs: <label>__invincible-agent__<model>__<tasks>.
#   - Blocked, headless, install cache: set INVBENCH_BLOCK_BENCHMARK=1, INVBENCH_NONINTERACTIVE=1 and
#     INVBENCH_INSTALL_CACHE=1 as for any run; they pass through.
#   - A blocked batch starts its own filter (bench/filter.sh) and takes it down when it ends. So it
#     refuses to start while the filter is up for another run, such as the TB2 repeats.
#
# Stopping a batch early: SIGTERM or Ctrl-C to this script. It stops the batch as it does a stopped or
# capped run:
#   - SIGTERM goes to the batch's Harbor, the "harbor run" child of its bench/run.sh (found by
#     parent PID, not by a pattern), and Harbor cancels the running trials;
#   - bench/run.sh records what ran (its summary; the token scrubbed from what the run wrote) and takes
#     down the filter it started;
#   - this script then closes the run on the proxy and writes the proxy's count.
# A SIGTERM to the batch's whole process group also stops it and closes the run. But bench/run.sh then
# dies at once: it skips its records, and takes the filter down while Harbor is still cancelling.
set -euo pipefail

RIG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BENCH_ROOT="${BENCH_ROOT:-/srv/invincible-bench}"
VENV="$BENCH_ROOT/tools/venv"
CONTROL="${INVBENCH_METER_CONTROL:-/run/invmeter/control.sock}"
PROBE_IMAGE=python:3.13-slim-bookworm   # filter.sh's test image: the base of 41 Terminal-Bench 2.0 task images
LABEL_KV="cc.invincible-bench.rig=amiriteorg/invincible-agent bench"
POLL_SEC=${INVBENCH_METER_POLL_SEC:-30}   # how often a batch asks the proxy about its run

log() { printf '[meter %s] %s\n' "$(date -u +%H:%M:%SZ)" "$*" >&2; }
die() { printf '[meter] error: %s\n' "$1" >&2; exit "${2:-2}"; }
usage() { awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "${BASH_SOURCE[0]}"; }

[[ $# -ge 1 ]] || { usage >&2; exit 2; }
COMMAND=$1
shift
case $COMMAND in
  -h|--help) usage; exit 0 ;;
  net|check|run) ;;
  *) die "unknown command '$COMMAND' (net, check, run; see --help)" ;;
esac
[[ $POLL_SEC =~ ^[1-9][0-9]*$ ]] || die "INVBENCH_METER_POLL_SEC must be a whole number of seconds above 0"
[[ $(id -u) -eq 0 ]] || die "run as root: the proxy's control socket and Docker are root's"
[[ -x $VENV/bin/python ]] || die "Harbor's Python is not installed in $VENV; run bench/setup-ultra.sh first"

# invbench.model_route, the one place the network, the address and the routes are written down.
route_py() {
  PYTHONPATH="$RIG_DIR" "$VENV/bin/python" -I -c '
import sys
sys.path.insert(0, sys.argv[1])
from invbench.model_route import main
sys.exit(main(sys.argv[2:]))' "$RIG_DIR" "$@"
}
env_lines=$(route_py meter-env) || die "invbench.model_route failed (above)"
eval "$env_lines"   # METER_NETWORK METER_SUBNET METER_ADDRESS METER_PORT METER_HOSTS METER_UPSTREAMS

net_ok() {
  [[ $(docker network inspect -f '{{range .IPAM.Config}}{{.Subnet}} {{.Gateway}}{{end}}' "$METER_NETWORK" 2>/dev/null) \
     == "$METER_SUBNET $METER_ADDRESS" ]]
}

make_net() {
  if docker network inspect "$METER_NETWORK" >/dev/null 2>&1; then
    net_ok || die "$METER_NETWORK exists but isn't $METER_SUBNET with the host at $METER_ADDRESS: remove it (with invmeter stopped) and run this again"
    log "$METER_NETWORK is there ($METER_SUBNET, the host at $METER_ADDRESS)"
  else
    docker network create --driver bridge --subnet "$METER_SUBNET" --gateway "$METER_ADDRESS" \
      --label "$LABEL_KV" "$METER_NETWORK" >/dev/null
    log "created $METER_NETWORK ($METER_SUBNET, the host at $METER_ADDRESS): invmeter can listen on $METER_ADDRESS:$METER_PORT now"
  fi
}

check_route() {
  net_ok || die "no $METER_NETWORK as it should be ($METER_SUBNET, the host at $METER_ADDRESS): run bench/meter.sh net"
  [[ -S $CONTROL ]] || die "no control socket at $CONTROL: is invmeter running? (systemctl start invmeter)"
  # The proxy's answer to a request with no route: a 404, given before any token is looked at.
  local reply
  reply=$(curl -s --max-time 10 "http://$METER_ADDRESS:$METER_PORT/" || true)
  [[ $reply == *"meter: no such route"* ]] \
    || die "the proxy doesn't answer on $METER_ADDRESS:$METER_PORT: its listen needs that address (TASK_NET_ADDR=$METER_ADDRESS in its install step)"
  # The same from a container on the network, by each provider's hostname, as a task container asks.
  local hosts=() host
  for host in $METER_HOSTS; do hosts+=(--add-host "$host:$METER_ADDRESS"); done
  # shellcheck disable=SC2086 # METER_HOSTS: hostnames, one word each
  docker run --rm --network "$METER_NETWORK" "${hosts[@]}" --label "$LABEL_KV" --cpu-shares 64 \
    "$PROBE_IMAGE" python3 -I -c '
import sys, urllib.error, urllib.request
port = sys.argv[1]
for host in sys.argv[2:]:
    try:
        urllib.request.urlopen(f"http://{host}:{port}/", timeout=10)
        sys.exit(f"{host}: a request with no route got 200, so this is not the metering proxy")
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")
        if e.code != 404 or "meter: no such route" not in body:
            sys.exit(f"{host}: {e.code} {body[:200]!r}, not the metering proxy")
    except OSError as e:
        sys.exit(f"{host}: no answer ({e})")
    print(f"{host}:{port} reaches the metering proxy")' "$METER_PORT" $METER_HOSTS >&2 \
    || die "a container on $METER_NETWORK doesn't reach the proxy (above)"
  log "route checked: the proxy at $METER_ADDRESS:$METER_PORT on $METER_NETWORK, reached from a container by $METER_HOSTS"
}

# The batch's run on the proxy: CLOSE_TOKEN while it is open, JOB_DIR where its count goes.
CLOSE_TOKEN="" JOB_DIR="" CAP="" UPSTREAM=""
close_run() {
  [[ -n $CLOSE_TOKEN ]] || return 0
  local reply=""
  # The token is in the URL, so curl reads the URL from stdin, never from its command line. The proxy
  # closes a run within about 30 s; requests still under way then get its 409.
  reply=$(printf 'url = "http://meter/runs/%s"\n' "$CLOSE_TOKEN" \
    | curl -s --max-time 120 --unix-socket "$CONTROL" -X DELETE --config -) || reply=""
  CLOSE_TOKEN=""
  if [[ $reply != *'"spentUsd"'* ]]; then
    log "could not close the run on the proxy (${reply:-no answer}); systemctl restart invmeter drops every open run"
    return 0
  fi
  if [[ -d $JOB_DIR ]]; then
    printf '%s' "$reply" | "$VENV/bin/python" -I -c '
import json, sys
out, cap, upstream, closed = sys.argv[1:]
r = json.load(sys.stdin)
record = {"run": r.get("run"), "upstream": upstream, "capUsd": float(cap), "spentUsd": r.get("spentUsd"),
          "requests": r.get("requests"), "closed_utc": closed}
with open(out, "w", encoding="utf-8") as fh:
    json.dump(record, fh, indent=2)' "$JOB_DIR/meter-run.json" "$CAP" "$UPSTREAM" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    PYTHONPATH="$RIG_DIR" "$VENV/bin/python" -m invbench.summarize "$JOB_DIR" --out-dir "$BENCH_ROOT/results" >/dev/null \
      || log "could not summarize $JOB_DIR again with the proxy's count"
  fi
  log "closed the run on the proxy: ${reply}"
}

# The batch's Harbor: the "harbor run" child of its bench/run.sh (the left side of run.sh's pipeline;
# nice and ionice exec into it). By parent PID, so no other process can match.
harbor_pid() { pgrep -P "$1" -f 'harbor run' | head -n 1; }

# Stops the batch: SIGTERM to its Harbor, which cancels the trials; bench/run.sh then records what ran.
stop_harbor() {   # $1: bench/run.sh's PID, $2: why
  local pid
  pid=$(harbor_pid "$1" || true)
  if [[ -n $pid ]]; then
    log "stopping the batch ($2): SIGTERM to Harbor ($pid)"
    kill -TERM "$pid" 2>/dev/null || true
  else
    log "stopping the batch ($2): Harbor is not running"
  fi
}

# Asks the proxy about the batch's run while bench/run.sh runs (GET /runs: open runs by name, with
# no tokens). It stops the batch once the proxy has stopped the run, refused one of its requests for
# the run's cap or the day's, or no longer has the run (closed, or the proxy restarted). Without
# GET /runs it says so and stops watching. It runs in the background and holds no token.
watch_meter() {   # $1: the run's name, $2: bench/run.sh's PID
  local verdict
  while kill -0 "$2" 2>/dev/null; do
    sleep "$POLL_SEC"
    kill -0 "$2" 2>/dev/null || return 0
    # shellcheck disable=SC2016 # the $ signs are Python's
    verdict=$(curl -s --max-time 10 --unix-socket "$CONTROL" http://meter/runs 2>/dev/null \
      | "$VENV/bin/python" -I -c '
import json, sys
name = sys.argv[1]
try:
    runs = json.load(sys.stdin)
except ValueError:
    runs = None
if isinstance(runs, dict):
    runs = runs.get("runs")
if not isinstance(runs, list):
    print("no-endpoint")
    sys.exit(0)
mine = [r for r in runs if isinstance(r, dict) and r.get("run") == name]
if not mine:
    print("the proxy has no open run by that name: it was closed, or the proxy restarted")
    sys.exit(0)
r = mine[0]
refused = r.get("refused") or {}
run_cap, day_cap = refused.get("runCap") or 0, refused.get("dayCap") or 0
spent, cap = float(r.get("spentUsd") or 0), float(r.get("capUsd") or 0)
if r.get("stopped"):
    print("the proxy stopped the run: a reply came at a speed or tier other than the standard one")
elif run_cap > 0:
    print(f"the run reached its cap: ${spent:.2f} spent of ${cap:.2f}, {run_cap} requests refused")
elif day_cap > 0:
    print(f"the cap for the day was reached: {day_cap} requests of this run refused")' "$1") || verdict=""
    case $verdict in
      "") ;;
      no-endpoint) log "the proxy has no GET /runs: no automatic stop for this batch"; return 0 ;;
      *) stop_harbor "$2" "$verdict"; return 0 ;;
    esac
  done
}

run_batch() {
  local label="" model a route reply token rc run_pid watch_pid
  while [[ $# -gt 0 ]]; do
    case $1 in
      --cap) CAP=${2:?--cap needs a value}; shift 2 ;;
      --label) label=${2:?--label needs a value}; shift 2 ;;
      *) break ;;
    esac
  done
  if ! [[ $CAP =~ ^[0-9]+([.][0-9]+)?$ ]] || ! awk -v c="$CAP" 'BEGIN { exit !(c > 0) }'; then
    die "--cap must be a number of US dollars above 0"
  fi
  [[ $label =~ ^[A-Za-z0-9._-]+$ ]] || die "--label is needed: letters, digits, '.', '_' and '-'"
  [[ $# -ge 1 ]] || die "name the model, e.g. gemini/models/gemini-4-neon"
  model=$1
  shift
  for a in "$@"; do
    [[ $a != --job-name ]] || die "the job is named after --label: leave out --job-name"
  done
  route=$(route_py shell --harness invincible-agent --model "$model") || die "no route through the proxy for $model (above)"
  eval "$route"   # METER_UPSTREAM, METER_BASE_URL, ...
  UPSTREAM=$METER_UPSTREAM
  # Named as compare.sh names its jobs: label, harness, model, and the tasks (all, tN or namedN).
  local scope=all named=0 i next
  for (( i = 1; i <= $#; i++ )); do
    case ${!i} in
      --task) named=$((named + 1)) ;;
      --tasks) next=$((i + 1)); scope="t${!next:-}" ;;
    esac
  done
  (( named == 0 )) || scope="named$named"
  local job="${label}__invincible-agent__${model//\//-}__${scope}"
  # The proxy lists a run by its name cut to 128 characters, and the batch finds its run by name.
  (( ${#job} <= 128 )) || die "the job name $job is over 128 characters: use a shorter --label"
  JOB_DIR="$BENCH_ROOT/jobs/$job"
  [[ ! -e $JOB_DIR ]] || die "job $job already exists: pick another --label"
  if [[ ${INVBENCH_BLOCK_BENCHMARK:-0} == 1 ]]; then
    # bench/run.sh would replace a running filter (a fresh CA) and take it down at its end, under
    # whichever run is using it.
    local filter=invbench-filter
    [[ ${INVBENCH_BENCHMARK:-terminal-bench-2.0} != swe-bench-verified ]] || filter=invbench-filter-swebv
    if [[ $(docker inspect -f '{{.State.Running}}' "$filter" 2>/dev/null) == true ]]; then
      die "the benchmark filter ($filter) is up for another run, such as the TB2 repeats; a blocked batch starts its own, so run it once that run has ended"
    fi
  fi
  check_route

  # Open the run. Its token stays in this process, and in bench/run.sh's environment.
  reply=$(printf '{"run": "%s", "capUsd": %s, "upstreams": ["%s"]}' "$job" "$CAP" "$UPSTREAM" \
    | curl -s --max-time 30 --unix-socket "$CONTROL" -X POST -H 'content-type: application/json' \
        --data-binary @- http://meter/runs) || die "the proxy's control socket did not answer"
  token=$(printf '%s' "$reply" | "$VENV/bin/python" -I -c '
import json, sys
try:
    print(json.load(sys.stdin).get("token") or "")
except ValueError:
    print("")')
  if [[ ! $token =~ ^meter-[0-9a-f]{48}$ ]]; then
    die "the proxy did not open the run: $(printf '%s' "$reply" | "$VENV/bin/python" -I -c '
import json, sys
try:
    print(json.load(sys.stdin).get("error") or "no error given")
except ValueError:
    print("an answer that is not JSON")')"
  fi
  CLOSE_TOKEN=$token
  trap close_run EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  log "opened run $job on the proxy: cap \$$CAP, upstream $UPSTREAM only"

  INVBENCH_METER=1 INVBENCH_METER_TOKEN="$token" INVBENCH_JOB_CAP_USD="$CAP" \
    "$RIG_DIR/run.sh" invincible-agent "$model" --job-name "$job" "$@" &
  run_pid=$!
  token=""
  # From here a signal stops the batch as a stopped or capped run does; the run closes after run.sh.
  trap 'stop_harbor "$run_pid" "this script got a signal"' HUP INT TERM
  watch_meter "$job" "$run_pid" &
  watch_pid=$!
  while :; do
    if wait "$run_pid"; then rc=0; else rc=$?; fi
    # A signal cuts the wait short (above 128) while run.sh still runs: wait for it again.
    if (( rc > 128 )) && kill -0 "$run_pid" 2>/dev/null; then continue; fi
    break
  done
  kill "$watch_pid" 2>/dev/null || true
  wait "$watch_pid" 2>/dev/null || true
  close_run
  exit "$rc"
}

case $COMMAND in
  net) make_net ;;
  check) check_route ;;
  run) run_batch "$@" ;;
esac
