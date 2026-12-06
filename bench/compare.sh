#!/usr/bin/env bash
# Run several harnesses head to head: same model, same tasks, side by side in time.
#
#   bench/compare.sh <model> [--tasks N] [--label NAME] <harness>...
#
# Each harness runs as its own bench/run.sh job with --concurrency 1, and at most 4 jobs run at
# once, so the host never has more than 4 tasks running (the rig's limit) and the harnesses meet
# the same API load and the same peak/off-peak prices. When a job ends, the next harness starts.
# At the end it prints one table of this comparison's runs; each run is also in results/index.md.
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
TASK_ARGS=() LABEL="$(date -u +%Y%m%dT%H%MZ)" SCOPE=all
while [[ $# -gt 0 ]]; do
  case $1 in
    --tasks) TASK_ARGS=(--tasks "${2:?--tasks needs a value}"); SCOPE="t$2"; shift 2 ;;
    --label) LABEL=${2:?--label needs a value}; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    -*) die "unknown option: $1" ;;
    *) break ;;
  esac
done
(( $# )) || die "name at least one harness"
[[ $LABEL =~ ^[A-Za-z0-9._-]+$ ]] || die "label may use only letters, digits, '.', '_' and '-'"
HARNESSES=("$@")

echo "[compare] $LABEL: ${HARNESSES[*]} on $MODEL ($SCOPE), up to $SLOTS at once" >&2
status=0
printf '%s\n' "${HARNESSES[@]}" | xargs -P "$SLOTS" -I{} \
  "$RIG_DIR/run.sh" {} "$MODEL" "${TASK_ARGS[@]}" --concurrency 1 \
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
