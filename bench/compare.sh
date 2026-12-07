#!/usr/bin/env bash
# Run several harnesses head to head: same model, same tasks, side by side in time.
#
#   bench/compare.sh <model> [--tasks N | --task NAME...] [--per-job C] [--side-by-side] [--label NAME] <harness>...
#
# Each harness runs as its own bench/run.sh job with --concurrency C (--per-job, default 1: 1, 2
# or 4), and 4/C jobs run at once, so the host never has more than 4 tasks running (the rig's
# limit). Harnesses start in the order given; when a job ends, the next one starts. With C=1 they
# all meet the same API load and prices; a larger C gets the first harnesses' results sooner.
# --side-by-side starts every harness's job at once instead: the host's slot gate (invbench.slot_gate)
# still allows 4 tasks, handing slots out first come, first served, so the harnesses' trials take
# turns and every harness starts within minutes of the others and meets the same hours.
# All jobs share one spend ledger (state/spend-<label>.jsonl) and cap file
# (state/spend-<label>-cap.json): see run.sh for the caps. At the end it prints one table of this
# comparison's runs; each run is also in results/index.md.
#
#   bench/compare.sh deepseek/deepseek-flash --tasks 5 terminus-2 claude-code opencode goose droid dsh
set -euo pipefail

RIG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BENCH_ROOT="${BENCH_ROOT:-/srv/invincible-bench}"
SLOTS=4

die() { printf '[compare] error: %s\n' "$1" >&2; exit 2; }
usage() { awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "${BASH_SOURCE[0]}"; }

if [[ $# -ge 1 && ( $1 == -h || $1 == --help ) ]]; then usage; exit 0; fi
[[ $# -ge 2 ]] || { usage >&2; exit 2; }
MODEL=$1
shift
TASK_ARGS=() NAMED=() LABEL="$(date -u +%Y%m%dT%H%MZ)" SCOPE=all PER_JOB=1 SIDE_BY_SIDE=0
while [[ $# -gt 0 ]]; do
  case $1 in
    --tasks) TASK_ARGS=(--tasks "${2:?--tasks needs a value}"); SCOPE="t$2"; shift 2 ;;
    --task) NAMED+=(--task "${2:?--task needs a value}"); shift 2 ;;
    --label) LABEL=${2:?--label needs a value}; shift 2 ;;
    --per-job) PER_JOB=${2:?--per-job needs a value}; shift 2 ;;
    --side-by-side) SIDE_BY_SIDE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    -*) die "unknown option: $1" ;;
    *) break ;;
  esac
done
(( $# )) || die "name at least one harness"
[[ $LABEL =~ ^[A-Za-z0-9._-]+$ ]] || die "label may use only letters, digits, '.', '_' and '-'"
[[ $PER_JOB =~ ^(1|2|4)$ ]] || die "--per-job must be 1, 2 or 4"
if (( ${#NAMED[@]} )); then TASK_ARGS=("${NAMED[@]}") SCOPE="named$(( ${#NAMED[@]} / 2 ))"; fi
HARNESSES=("$@")
JOBS_AT_ONCE=$((SLOTS / PER_JOB))
(( SIDE_BY_SIDE )) && JOBS_AT_ONCE=${#HARNESSES[@]}   # the slot gate keeps the host at its limit
export INVBENCH_SPEND_LEDGER="${INVBENCH_SPEND_LEDGER:-$BENCH_ROOT/state/spend-$LABEL.jsonl}"
export INVBENCH_SPEND_CAP_FILE="${INVBENCH_SPEND_CAP_FILE:-$BENCH_ROOT/state/spend-$LABEL-cap.json}"

if [[ ${INVBENCH_BLOCK_BENCHMARK:-0} == 1 ]]; then
  # One filter for the whole comparison: a fresh CA, proven before any job starts, removed with
  # its keys when the comparison ends. The jobs leave it alone.
  "$RIG_DIR/filter.sh" up >&2 || die "could not start the filter"
  trap '"$RIG_DIR/filter.sh" down >&2' EXIT
  install -d -m 0700 "$BENCH_ROOT/logs"
  if ! "$RIG_DIR/filter.sh" test 2>&1 | tee "$BENCH_ROOT/logs/$LABEL-filter-test.log" >&2; then
    die "the filter failed its tests (logs/$LABEL-filter-test.log); not running"
  fi
  export INVBENCH_FILTER_OWNED=1
fi
echo "[compare] $LABEL: ${HARNESSES[*]} on $MODEL ($SCOPE), $JOBS_AT_ONCE jobs of $PER_JOB tasks at once$( (( SIDE_BY_SIDE )) && echo ", side by side under the host's slot gate")" >&2
echo "[compare] spend ledger $INVBENCH_SPEND_LEDGER, cap file $INVBENCH_SPEND_CAP_FILE" >&2
status=0
printf '%s\n' "${HARNESSES[@]}" | xargs -P "$JOBS_AT_ONCE" -I{} \
  "$RIG_DIR/run.sh" {} "$MODEL" "${TASK_ARGS[@]}" --concurrency "$PER_JOB" \
  --job-name "${LABEL}__{}__${MODEL//\//-}__${SCOPE}" || status=$?

jobs=()
for h in "${HARNESSES[@]}"; do
  f="$BENCH_ROOT/results/${LABEL}__${h}__${MODEL//\//-}__${SCOPE}.json"
  [[ -f $f ]] && jobs+=("$f")
done
if (( ${#jobs[@]} )); then
  echo >&2
  PYTHONPATH="$RIG_DIR" "$BENCH_ROOT/tools/venv/bin/python" -m invbench.summarize --table "${jobs[@]}"
fi
exit "$status"
