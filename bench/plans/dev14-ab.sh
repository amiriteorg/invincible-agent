#!/usr/bin/env bash
# A quality fix's TB2 step: Invincible-agent on Terminal-Bench 2.0's 14 development tasks of the 9 Dec batches, 3
# attempts each, on deepseek/deepseek-flash through the metering proxy, in two arms: base (main's commit) and after
# (the fix's commit). The fix's own section in bench/plans/README.md names it, its label and its commits; the rule is
# bench/plans/quality_rule.py's, fixed before any run. Step 1, the traps A/B, comes first, and this step runs only if
# it held. Run as root on the rig host, from a checkout of this repository, when the orchestrator schedules it.
#
#   bench/plans/dev14-ab.sh --label NAME --base-commit SHA --after-commit SHA         the dry run (the default): the
#                                           proxy's route (bench/meter.sh check), then each arm's job resolved
#                                           (bench/run.sh --dry-run, through the proxy's route). No run opens on the
#                                           proxy, no model is called, no trial starts.
#   bench/plans/dev14-ab.sh --label NAME --base-commit SHA --after-commit SHA --run   the paid runs: the same
#                                           checks, then the base and after arms, one bench/meter.sh run each
#
# Options:
#   --label NAME        the fix's label, from its README section: lowercase letters, digits and '-'
#   --base-commit SHA   the base arm's commit, in full (40 characters): main's commit on the day
#   --after-commit SHA  the after arm's commit, in full: the fix's commit
#   --arm base|after    one arm only, e.g. the next once an earlier one has run
#   --label-suffix S    a re-run's labels: NAME-<arm>-S
#   --tasks A,B,...     a named-task A/B's own tasks, in place of the 14: each a development task (bench/splits/tb2-2.0.json)
#   --rounds R          interleave the arms: R rounds of one attempt per task, each round both arms, base first in odd
#                       rounds and after first in even ones (ABBA), so drift in the rig's load and the provider's falls on
#                       both alike. Labels NAME-<arm>-r<i>; each batch capped at its share of $4 for 42 trials
#   --from-round N      a round plan resumed at round N (both arms of it, in its order); --arm doesn't combine with rounds
#   -h, --help          show this help
#
# Each arm is one batch, on Terminal-Bench 2.0, blocked, headless, with the install cache and the peak hold
# (INVBENCH_BLOCK_BENCHMARK, INVBENCH_NONINTERACTIVE, INVBENCH_INSTALL_CACHE, INVBENCH_PEAK_HOLD):
#   bench/meter.sh run --cap 4 --label NAME-<arm> deepseek/deepseek-flash \
#     --agent-ref <commit> --concurrency 4 --task <each of the 14> -- -k 3
# Its job is NAME-<arm>__invincible-agent__deepseek-deepseek-flash__named14. INVBENCH_EXTRA_COMPOSE and the rig's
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

RUN=0 ONLY="" SUFFIX="" LABEL="" TASK_LIST="" ROUNDS=1 FROM_ROUND=1
while [[ $# -gt 0 ]]; do
  case $1 in
    --run) RUN=1; shift ;;
    --base-commit) COMMIT[base]=${2:?--base-commit needs a value}; shift 2 ;;
    --after-commit) COMMIT[after]=${2:?--after-commit needs a value}; shift 2 ;;
    --label) LABEL=${2:?--label needs a value}; shift 2 ;;
    --arm) ONLY=${2:?--arm needs a value}; shift 2 ;;
    --label-suffix) SUFFIX=${2:?--label-suffix needs a value}; shift 2 ;;
    --tasks) TASK_LIST=${2:?--tasks needs a value}; shift 2 ;;
    --rounds) ROUNDS=${2:?--rounds needs a value}; shift 2 ;;
    --from-round) FROM_ROUND=${2:?--from-round needs a value}; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done
[[ $LABEL =~ ^[a-z0-9][a-z0-9-]*$ ]] || die "--label takes the fix's label from its README section: lowercase letters, digits and '-'"
ARMS=(base after)
if [[ -n $ONLY ]]; then
  [[ $ONLY == base || $ONLY == after ]] || die "--arm is base or after"
  ARMS=("$ONLY")
fi
for arm in "${ARMS[@]}"; do
  [[ -n ${COMMIT[$arm]:-} ]] || die "the $arm arm needs --$arm-commit <full hash>"
  [[ ${COMMIT[$arm]} =~ ^[0-9a-f]{40}$ ]] || die "--$arm-commit takes a full 40-character commit hash, not '${COMMIT[$arm]}'"
done
if [[ ${#ARMS[@]} -eq 2 && ${COMMIT[base]} == "${COMMIT[after]}" ]]; then
  die "--base-commit and --after-commit are the same commit: the after arm's is the fix's"
fi
[[ -z $SUFFIX || $SUFFIX =~ ^[A-Za-z0-9._-]+$ ]] || die "--label-suffix may use only letters, digits, '.', '_' and '-'"
[[ $ROUNDS =~ ^[1-9][0-9]?$ ]] || die "--rounds takes a whole number from 1 to 99"
[[ $FROM_ROUND =~ ^[1-9][0-9]?$ ]] && (( FROM_ROUND <= ROUNDS )) || die "--from-round takes a round from 1 to --rounds ($ROUNDS)"
(( ROUNDS == 1 || ${#ARMS[@]} == 2 )) || die "--arm doesn't combine with --rounds: a round runs both arms; resume with --from-round"
if [[ -n $TASK_LIST ]]; then
  IFS=, read -r -a TASKS <<< "$TASK_LIST"
  # Development tasks alone, each once: a held-out or unknown task is refused before anything runs.
  bad=$(python3 -I -c 'import json, sys
splits = json.load(open(sys.argv[1], encoding="utf-8"))
tasks = sys.argv[2:]
bad = [t for t in tasks if t not in splits["dev"] or t in splits["heldout"]]
print(" ".join(bad + (["(a task named twice)"] if len(set(tasks)) != len(tasks) else [])))' "$RIG_DIR/splits/tb2-2.0.json" "${TASKS[@]}") \
    || die "the task split couldn't be read"
  [[ -z $bad ]] || die "--tasks takes development tasks only, each once: $bad"
fi
if (( ROUNDS > 1 )); then
  ATTEMPTS=1
  # Each batch's share of the 14 x 3 plan's cap, rounded up to a cent.
  CAP_USD=$(awk -v n="$(( ${#TASKS[@]} * ATTEMPTS ))" -v c="$CAP_USD" 'BEGIN { v = c * n / 42; printf "%.2f", (v == int(v * 100) / 100) ? v : int(v * 100 + 1) / 100 }')
fi

export INVBENCH_BENCHMARK=terminal-bench-2.0 INVBENCH_BLOCK_BENCHMARK=1 INVBENCH_NONINTERACTIVE=1 \
  INVBENCH_INSTALL_CACHE=1 INVBENCH_PEAK_HOLD=1
unset INVBENCH_METER INVBENCH_METER_TOKEN   # bench/meter.sh opens the run and passes its token itself

TASK_ARGS=()
for t in "${TASKS[@]}"; do TASK_ARGS+=(--task "$t"); done
# An arm's label, with its round's where the arms interleave: NAME-<arm>[-r<round>][-<suffix>].
label() { printf '%s-%s%s%s' "$LABEL" "$1" "${2:+-r$2}" "${SUFFIX:+-$SUFFIX}"; }
# The job bench/meter.sh makes for an arm's batch: <label>__invincible-agent__<model>__named<tasks>.
job() { printf '%s__invincible-agent__%s__named%d' "$(label "$1" "${2:-}")" "${MODEL//\//-}" "${#TASKS[@]}"; }
batch() {   # an arm's bench/meter.sh run (its round, where they interleave), as an array named BATCH
  BATCH=("$RIG_DIR/meter.sh" run --cap "$CAP_USD" --label "$(label "$1" "${2:-}")" "$MODEL"
         --agent-ref "${COMMIT[$1]}" --concurrency "$CONCURRENCY" "${TASK_ARGS[@]}" -- -k "$ATTEMPTS")
}
# The batches in order, each "arm round" (round empty when the arms don't interleave): ABBA across rounds.
PLAN=()
if (( ROUNDS == 1 )); then
  for arm in "${ARMS[@]}"; do PLAN+=("$arm "); done
else
  for (( r = FROM_ROUND; r <= ROUNDS; r++ )); do
    if (( r % 2 )); then PLAN+=("base $r" "after $r"); else PLAN+=("after $r" "base $r"); fi
  done
fi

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

log "the quality fix $LABEL, step 2: ${#TASKS[@]} development tasks x $ATTEMPTS attempts$( (( ROUNDS > 1 )) && echo " x $ROUNDS rounds (interleaved, from round $FROM_ROUND)"), $MODEL through the metering proxy; arms: ${ARMS[*]}"
log "extra compose overlays: ${INVBENCH_EXTRA_COMPOSE:-none}; bench/run.sh adds TB2's own (compose/debian-archive.yaml)"
"$RIG_DIR/meter.sh" check
for step in "${PLAN[@]}"; do
  read -r arm round <<< "$step"
  log "the $arm arm${round:+, round $round}, Invincible-agent ${COMMIT[$arm]}: job $(job "$arm" "$round"), resolved without a token"
  INVBENCH_METER=1 INVBENCH_JOB_CAP_USD="$CAP_USD" "$RIG_DIR/run.sh" invincible-agent "$MODEL" \
    --job-name "$(job "$arm" "$round")" --agent-ref "${COMMIT[$arm]}" --concurrency "$CONCURRENCY" "${TASK_ARGS[@]}" \
    --dry-run -- -k "$ATTEMPTS"
done
(( STOP_RC == 0 )) || die "stopped by a signal" "$STOP_RC"

if (( ! RUN )); then
  for step in "${PLAN[@]}"; do
    read -r arm round <<< "$step"
    batch "$arm" "$round"
    log "--run would start: bench/meter.sh ${BATCH[*]:1}"
  done
  log "dry run done: no run opened on the proxy, no model called, no trial started; --run starts the paid batches"
  exit 0
fi

for step in "${PLAN[@]}"; do
  read -r arm round <<< "$step"
  if [[ -n $round ]]; then
    log "the $arm arm, round $round, starts: capped at \$$CAP_USD on the proxy"
  else
    log "the $arm arm starts: capped at \$$CAP_USD on the proxy, about 2-3 h at concurrency $CONCURRENCY"
  fi
  batch "$arm" "$round"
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
  log "the $arm arm${round:+, round $round,} is done: results/$(job "$arm" "$round").json and .md under ${BENCH_ROOT:-/srv/invincible-bench}, the proxy's count in its job's meter-run.json"
done
log "plan done"
