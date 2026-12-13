#!/usr/bin/env bash
# DeepSeek's reasoning effort at low, step 2: Invincible-agent on Terminal-Bench 2.0's 14 development tasks of the 9 Dec
# batches, 3 attempts each, on deepseek/deepseek-flash through the metering proxy, in two arms: base (DeepSeek's
# default effort, high) and low. Step 1, the traps A/B, comes first, and this step runs only if it held. Both steps'
# rules were set before either runs (bench/plans/README.md), and bench/plans/effort_rule.py applies them. Run as root on
# the rig host, from a checkout of this repository, once the TB2 repeats and the head-to-head have finished (the
# orchestrator schedules it) and the proxy takes reasoning_effort.
#
#   bench/plans/effort-low.sh --base-commit SHA --low-commit SHA         the dry run (the default): the proxy's route
#                                           (bench/meter.sh check), then each arm's job resolved (bench/run.sh
#                                           --dry-run, through the proxy's route). No run opens on the proxy, no
#                                           model is called, no trial starts.
#   bench/plans/effort-low.sh --base-commit SHA --low-commit SHA --run   the paid runs: the same checks, then the base
#                                           and low arms, one bench/meter.sh run each
#
# Options:
#   --base-commit SHA   the base arm's commit, in full (40 characters): main's commit on the day
#   --low-commit SHA    the low arm's commit, in full: the base commit plus one change, DeepSeek's profile at effort
#                       low (src/providers/profiles.ts, and the golden request it changes), on a branch of this
#                       repository. Made only once step 1 has passed.
#   --arm base|low      one arm only, e.g. the next once an earlier one has run
#   --label-suffix S    a re-run's labels: effort-<arm>-S
#   -h, --help          show this help
#
# Each arm is one batch, on Terminal-Bench 2.0, blocked, headless, with the install cache and the peak hold
# (INVBENCH_BLOCK_BENCHMARK, INVBENCH_NONINTERACTIVE, INVBENCH_INSTALL_CACHE, INVBENCH_PEAK_HOLD):
#   bench/meter.sh run --cap 4 --label effort-<arm> deepseek/deepseek-flash \
#     --agent-ref <commit> --concurrency 4 --task <each of the 14> -- -k 3
# Its job is effort-<arm>__invincible-agent__deepseek-deepseek-flash__named14. INVBENCH_EXTRA_COMPOSE and the rig's
# other settings pass through, the same for both arms; each run records them.
#
# One arm after the other. A blocked batch starts its own filter, so it can't start while another run's filter is up:
# bench/meter.sh then says so and stops. An arm that ends with an error stops the plan, and the next arm doesn't start.
#
# Stopping: SIGTERM or Ctrl-C to this script. It passes SIGTERM on to the running arm's bench/meter.sh (its PID is
# logged when the arm starts). That stops the batch, records what ran and closes its run on the proxy. No later arm
# starts.
set -euo pipefail

RIG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

MODEL=deepseek/deepseek-flash
CAP_USD=4          # per arm: about three times the 9 Dec arms' cost on these tasks
CONCURRENCY=4      # the host's 4 task slots, one arm's job at a time: the same for both arms
ATTEMPTS=3         # Harbor's -k: attempts per task
declare -A COMMIT=()
# The 9 Dec batches' tasks that are development tasks (bench/splits/tb2-2.0.json): all 15 but the one held out.
TASKS=(regex-log reshard-c4-data overfull-hbox chess-best-move llm-inference-batching-scheduler
       largest-eigenval count-dataset-tokens raman-fitting vulnerable-secret kv-store-grpc
       path-tracing-reverse pypi-server torch-tensor-parallelism mailman)

log() { printf '[plan %s] %s\n' "$(date -u +%H:%M:%SZ)" "$*" >&2; }
die() { printf '[plan] error: %s\n' "$1" >&2; exit "${2:-2}"; }
usage() { awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "${BASH_SOURCE[0]}"; }

RUN=0 ONLY="" SUFFIX=""
while [[ $# -gt 0 ]]; do
  case $1 in
    --run) RUN=1; shift ;;
    --base-commit) COMMIT[base]=${2:?--base-commit needs a value}; shift 2 ;;
    --low-commit) COMMIT[low]=${2:?--low-commit needs a value}; shift 2 ;;
    --arm) ONLY=${2:?--arm needs a value}; shift 2 ;;
    --label-suffix) SUFFIX=${2:?--label-suffix needs a value}; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done
ARMS=(base low)
if [[ -n $ONLY ]]; then
  [[ $ONLY == base || $ONLY == low ]] || die "--arm is base or low"
  ARMS=("$ONLY")
fi
for arm in "${ARMS[@]}"; do
  [[ -n ${COMMIT[$arm]:-} ]] || die "the $arm arm needs --$arm-commit <full hash>"
  [[ ${COMMIT[$arm]} =~ ^[0-9a-f]{40}$ ]] || die "--$arm-commit takes a full 40-character commit hash, not '${COMMIT[$arm]}'"
done
if [[ ${#ARMS[@]} -eq 2 && ${COMMIT[base]} == "${COMMIT[low]}" ]]; then
  die "--base-commit and --low-commit are the same commit: the low arm's is the base plus DeepSeek's profile at low"
fi
[[ -z $SUFFIX || $SUFFIX =~ ^[A-Za-z0-9._-]+$ ]] || die "--label-suffix may use only letters, digits, '.', '_' and '-'"

export INVBENCH_BENCHMARK=terminal-bench-2.0 INVBENCH_BLOCK_BENCHMARK=1 INVBENCH_NONINTERACTIVE=1 \
  INVBENCH_INSTALL_CACHE=1 INVBENCH_PEAK_HOLD=1
unset INVBENCH_METER INVBENCH_METER_TOKEN   # bench/meter.sh opens the run and passes its token itself

TASK_ARGS=()
for t in "${TASKS[@]}"; do TASK_ARGS+=(--task "$t"); done
label() { printf 'effort-%s%s' "$1" "${SUFFIX:+-$SUFFIX}"; }
# The job bench/meter.sh makes for an arm's batch: <label>__invincible-agent__<model>__named<tasks>.
job() { printf '%s__invincible-agent__%s__named%d' "$(label "$1")" "${MODEL//\//-}" "${#TASKS[@]}"; }
batch() {   # an arm's bench/meter.sh run, as an array named BATCH
  BATCH=("$RIG_DIR/meter.sh" run --cap "$CAP_USD" --label "$(label "$1")" "$MODEL"
         --agent-ref "${COMMIT[$1]}" --concurrency "$CONCURRENCY" "${TASK_ARGS[@]}" -- -k "$ATTEMPTS")
}

# A signal stops the running arm through its bench/meter.sh, and no later arm starts.
BATCH_PID="" STOP_RC=0
on_signal() {
  STOP_RC=$1
  if [[ -n $BATCH_PID ]]; then
    log "stopping: SIGTERM to bench/meter.sh ($BATCH_PID), which stops its batch and closes its run"
    kill -TERM "$BATCH_PID" 2>/dev/null || true
  fi
}
trap 'on_signal 129' HUP
trap 'on_signal 130' INT
trap 'on_signal 143' TERM

log "DeepSeek's reasoning effort at low, step 2: ${#TASKS[@]} development tasks x $ATTEMPTS attempts, $MODEL through the metering proxy; arms: ${ARMS[*]}"
log "extra compose overlays: ${INVBENCH_EXTRA_COMPOSE:-none}; bench/run.sh adds TB2's own (compose/debian-archive.yaml)"
"$RIG_DIR/meter.sh" check
for arm in "${ARMS[@]}"; do
  log "the $arm arm, Invincible-agent ${COMMIT[$arm]}: job $(job "$arm"), resolved without a token"
  INVBENCH_METER=1 INVBENCH_JOB_CAP_USD="$CAP_USD" "$RIG_DIR/run.sh" invincible-agent "$MODEL" \
    --job-name "$(job "$arm")" --agent-ref "${COMMIT[$arm]}" --concurrency "$CONCURRENCY" "${TASK_ARGS[@]}" \
    --dry-run -- -k "$ATTEMPTS"
done
(( STOP_RC == 0 )) || die "stopped by a signal" "$STOP_RC"

if (( ! RUN )); then
  for arm in "${ARMS[@]}"; do
    batch "$arm"
    log "--run would start: bench/meter.sh ${BATCH[*]:1}"
  done
  log "dry run done: no run opened on the proxy, no model called, no trial started; --run starts the paid batches"
  exit 0
fi

for arm in "${ARMS[@]}"; do
  log "the $arm arm starts: capped at \$$CAP_USD on the proxy, about 2-3 h at concurrency $CONCURRENCY"
  batch "$arm"
  "${BATCH[@]}" &
  BATCH_PID=$!
  log "the $arm arm: bench/meter.sh is PID $BATCH_PID"
  while :; do
    if wait "$BATCH_PID"; then rc=0; else rc=$?; fi
    # A signal cuts the wait short (above 128) while the batch still runs: wait for it again.
    if (( rc > 128 )) && kill -0 "$BATCH_PID" 2>/dev/null; then continue; fi
    break
  done
  BATCH_PID=""
  (( STOP_RC == 0 )) || die "stopped by a signal during the $arm arm (bench/meter.sh ended with $rc); no later arm started" "$STOP_RC"
  (( rc == 0 )) || die "the $arm arm ended with $rc (above); no later arm started" "$rc"
  log "the $arm arm is done: results/$(job "$arm").json and .md under ${BENCH_ROOT:-/srv/invincible-bench}, the proxy's count in its job's meter-run.json"
done
log "plan done"
