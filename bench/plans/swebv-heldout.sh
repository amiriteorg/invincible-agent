#!/usr/bin/env bash
# SWE-bench Verified held-out head-to-head driver: Invincible-agent (6a2a2a5) vs the TB2 repeats'
# Claude Code (2.1.337) and Droid (1.28.0) on a held-out sample pinned in a splits file: by default
# bench/splits/swebv-heldout.json (#119, 100 tasks); another, of any size from 30, with --splits.
# Same model (deepseek/deepseek-flash), blocked through
# SWE-bench's own filter (invbench-filter-swebv), headless, install cache, peak hold, and spend/
# balance caps as the TB2 repeats.
#
# Count recommendation, for the first sample: default RUNS=1 (100 tasks x 3 harnesses = 300 trials, ~13-20 h off-peak,
# ~$12-$15). That fits the Wed 16 / Thu 17 Dec schedule (either in Fri ~13:30 -> Sat 10:00 UTC if
# smoke confirms fast trials, or right after tb2-headtohead.sh exits) and the post-TB2 DeepSeek
# balance. Pass --runs 3 (or RUNS=3) if the smoke estimate, balance (~$36-$45) and schedule
# (Fri 18 - Sun 20 Dec after tb2-headtohead.sh) allow three full runs.
#
# Note on PeakGate at rig pin 8bc2071: invbench.analysis.task_timeouts globs */*/task.toml (TB2),
# not packages/swe-bench/<id>/<hash>/task.toml, so PeakGate falls back to max(known)=7200 s (+600 s
# setup = 130 min). On weekends (Fri 10:00 -> Sun 22:50 UTC) there are zero peak holds; on weekdays
# new trials hold from 22:50 UTC until 10:00 UTC (conservative: guarantees zero peak-priced calls).
#
# Strict TB2 mutual exclusion: refuses to start or continue (exit 4) whenever tb2-repeats.sh or
# tb2-headtohead.sh is actively running a job, invbench-filter is up, another harbor/run.sh/
# compare.sh process is active, or the next TB2 scheduled start is within MIN_WINDOW_SEC. While a
# pull, smoke or full run is in flight, a background watchdog checks every 30 s and cleanly stops
# only this script's child PIDs (SIGTERM to child harbor processes, waiting for filter.sh down) if
# TB2 starts or the next TB2 start is within STOP_BEFORE_TB2_SEC (default 900 s = 15 min).
#
# Resume across TB2 windows: bench/run.sh at 8bc2071 refuses to write into an existing job folder,
# so a run stopped by the watchdog (or Ctrl-C) resumes on the next --run invocation as a new part
# (<label>-p2, -p3, ...). For each harness independently, the driver scans prior parts' trial
# result.json files and runs ONLY tasks lacking a completed trial (finished_at set and
# exception_type != CancelledError, which is what Harbor 0.28 records on SIGTERM). Resumed parts
# launch each harness with its exact remaining task list side by side under one shared
# invbench-filter-swebv and one spend ledger, and bench/h2h_report.py accepts multi-part logical
# runs as PART1+PART2 (requiring every sample task completed once per harness, zero duplicates).
#
# Usage (read-only preview first; install and run as root on Ultra):
#   bench/plans/swebv-heldout.sh [--splits PATH]                 dry run (default): checks pins,
#                                                                splits, and TB2 window; spends $0
#   bench/plans/swebv-heldout.sh --check-window                  exit 0 if window open, 4 if closed
#   bench/plans/swebv-heldout.sh --pull [--splits PATH]          pull, verify, gitcheck, and build
#                                                                the sample's pinned SWE-bench images
#   bench/plans/swebv-heldout.sh --smoke [--splits PATH]         3-task smoke per harness (outside
#                                                                the sample) + print time/cost estimate
#   bench/plans/swebv-heldout.sh --run [--runs 1|3] [--splits PATH]
#                                                                verify/run smoke first, verify
#                                                                images, then run 1..RUNS full runs
#
# Installing on Ultra (example, run as root):
#   install -m 0700 bench/plans/swebv-heldout.sh /srv/invincible-bench/state/swebv-heldout.sh
#   install -m 0644 bench/splits/swebv-heldout.json /srv/invincible-bench/state/swebv-heldout.json
#   nohup bash /srv/invincible-bench/state/swebv-heldout.sh --smoke \
#     >> /srv/invincible-bench/logs/swebv-heldout-driver.out 2>&1 &
#
# Options:
#   --dry-run                preview pins, splits, window status and commands (default; spends $0)
#   --check-window           print TB2 window status and exit 0 (open) or 4 (closed)
#   --pull                   pull, verify, gitcheck and build the sample's held-out SWE-bench images
#   --smoke                  run the 3-task smoke per harness and print time/cost estimate
#   --run                    run smoke (unless already clean) then 1..RUNS full runs of the sample
#   --runs N                 number of full runs of the sample per harness: 1..3 (default: $RUNS or 1)
#   --splits PATH            path to swebv-heldout.json (auto-discovered if omitted)
#   --ia-commit SHA          40-hex Invincible-agent commit (default: 6a2a2a56407b60ca658852f71545728c0f148fcb)
#   --label-prefix PREFIX    job label prefix (default: swebv-heldout)
#   --smoke-label LABEL      smoke job label (default: <label-prefix>-smoke)
#   --force-smoke            re-run smoke even if clean smoke jobs already exist
#   --min-window-sec SEC     minimum free window required before starting (override mode default)
#   --stop-before-sec SEC    stop child jobs this many seconds before TB2 starts (default: 900)
#   --per-hour N             Docker Hub pull pace for --pull (default: 60; keeps 40 headroom)
#   --require-open-window    with --dry-run, exit 4 if TB2 window is closed
#   -h, --help               show this help
#
# Exit codes:
#   0  success
#   2  usage, pin, version, splits, or root check error
#   3  smoke failed (error, missing verifier result, or wrong harness version/commit); nothing more starts
#   4  TB2 window closed or watchdog stopped the run before TB2; refuses to start or continue
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
B="${BENCH_ROOT:-/srv/invincible-bench}"
RIG_REPO="${RIG_REPO:-$B/rig-runs}"
RIG_DIR="$RIG_REPO/bench"
RIG_PIN="${RIG_PIN:-8bc2071253eb6bf233e6429096b792b8c977feeb}"
NEW_IA="${NEW_IA:-6a2a2a56407b60ca658852f71545728c0f148fcb}"
EXPECTED_CC_VERSION="2.1.337"
EXPECTED_DROID_VERSION="1.28.0"
MODEL="deepseek/deepseek-flash"
HARNESSES=(invincible-agent claude-code droid)
# Three fast, diverse tasks from the 20-task blocked oracle run (swebv-oracle-20261207d__blocked.json),
# all in swebv-heldout.json's excluded set and outside the sample (images already on Ultra).
SMOKE_TASKS=(django__django-11815 scikit-learn__scikit-learn-13779 pytest-dev__pytest-6197)

MODE="dry-run"
RUNS="${RUNS:-1}"
SPLITS="${SPLITS:-}"
LABEL_PREFIX="${LABEL_PREFIX:-swebv-heldout}"
SMOKE_LABEL=""
FORCE_SMOKE=0
MIN_WINDOW_OVERRIDE=""
STOP_BEFORE_TB2_SEC="${STOP_BEFORE_TB2_SEC:-900}"
PULL_PER_HOUR="${PULL_PER_HOUR:-60}"
REQUIRE_OPEN_WINDOW=0
WATCHDOG_POLL_SEC="${INVBENCH_WATCHDOG_POLL_SEC:-30}"
CI_POLL_SEC="${INVBENCH_CI_POLL_SEC:-60}"
STOP_GRACE_SEC="${INVBENCH_STOP_GRACE_SEC:-60}"

SMOKE_JOB_CAP_USD="${SMOKE_JOB_CAP_USD:-5}"
SMOKE_TOTAL_CAP_USD="${SMOKE_TOTAL_CAP_USD:-12}"
RUN_JOB_CAP_USD="${RUN_JOB_CAP_USD:-10}"
RUN_TOTAL_CAP_USD="${RUN_TOTAL_CAP_USD:-25}"

log() { printf '[swebv %s] %s\n' "$(date -u +%FT%TZ)" "$*" >&2; }
die() { printf '[swebv] error: %s\n' "$1" >&2; exit "${2:-2}"; }
usage() { awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "${BASH_SOURCE[0]}"; }

# ------------------------------------------------------------------------------------ arguments
while [[ $# -gt 0 ]]; do
  case $1 in
    --dry-run) MODE="dry-run"; shift ;;
    --check-window) MODE="check-window"; shift ;;
    --pull) MODE="pull"; shift ;;
    --smoke) MODE="smoke"; shift ;;
    --run) MODE="run"; shift ;;
    --runs) RUNS=${2:?--runs needs a value}; shift 2 ;;
    --splits) SPLITS=${2:?--splits needs a value}; shift 2 ;;
    --ia-commit) NEW_IA=${2:?--ia-commit needs a value}; shift 2 ;;
    --label-prefix) LABEL_PREFIX=${2:?--label-prefix needs a value}; shift 2 ;;
    --smoke-label) SMOKE_LABEL=${2:?--smoke-label needs a value}; shift 2 ;;
    --force-smoke) FORCE_SMOKE=1; shift ;;
    --min-window-sec) MIN_WINDOW_OVERRIDE=${2:?--min-window-sec needs a value}; shift 2 ;;
    --stop-before-sec) STOP_BEFORE_TB2_SEC=${2:?--stop-before-sec needs a value}; shift 2 ;;
    --per-hour) PULL_PER_HOUR=${2:?--per-hour needs a value}; shift 2 ;;
    --require-open-window) REQUIRE_OPEN_WINDOW=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

[[ -n $SMOKE_LABEL ]] || SMOKE_LABEL="${LABEL_PREFIX}-smoke"
[[ $NEW_IA =~ ^[0-9a-f]{40}$ ]] || die "NEW_IA must be a full 40-character commit hash, got '$NEW_IA'"
[[ $RIG_PIN =~ ^[0-9a-f]{40}$ ]] || die "RIG_PIN must be a full 40-character commit hash, got '$RIG_PIN'"
[[ $RUNS =~ ^[1-3]$ ]] || die "--runs must be 1, 2, or 3, got '$RUNS'"
[[ $LABEL_PREFIX =~ ^[A-Za-z0-9._-]+$ ]] || die "--label-prefix has invalid characters: '$LABEL_PREFIX'"
[[ $SMOKE_LABEL =~ ^[A-Za-z0-9._-]+$ ]] || die "--smoke-label has invalid characters: '$SMOKE_LABEL'"
[[ $STOP_BEFORE_TB2_SEC =~ ^[0-9]+$ ]] || die "--stop-before-sec must be a non-negative integer"
[[ $PULL_PER_HOUR =~ ^[1-9][0-9]*$ ]] || die "--per-hour must be a positive integer"
if [[ -n $MIN_WINDOW_OVERRIDE && ! $MIN_WINDOW_OVERRIDE =~ ^[0-9]+$ ]]; then
  die "--min-window-sec must be a non-negative integer"
fi

# Pick Python: prefer the rig's venv, falling back to system python3 for host-independent checks.
if [[ -n ${PYTHON_BIN:-} ]]; then
  PY="$PYTHON_BIN"
elif [[ -x "$B/tools/venv/bin/python" ]]; then
  PY="$B/tools/venv/bin/python"
else
  PY="$(command -v python3 || true)"
fi
[[ -n $PY && -x $PY ]] || die "python3 not found (expected $B/tools/venv/bin/python or python3)"

# Auto-discover swebv-heldout.json when --splits is omitted.
if [[ -z $SPLITS ]]; then
  for cand in \
    "$B/state/swebv-heldout.json" \
    "$SCRIPT_DIR/../splits/swebv-heldout.json" \
    "$RIG_DIR/splits/swebv-heldout.json"; do
    if [[ -f $cand ]]; then
      SPLITS="$cand"
      break
    fi
  done
fi

# Low-priority command prefix (nice 19 + ionice idle on Linux; nice 19 where ionice is absent).
low_prio() {
  if [[ ${INVBENCH_NO_IONICE:-0} != 1 ]] && command -v ionice >/dev/null 2>&1; then
    nice -n 19 ionice -c 3 "$@"
  else
    nice -n 19 "$@"
  fi
}

# ------------------------------------------------------------------------------------ window guard
# Inspects live processes, Docker's TB2 filter container (invbench-filter), and the TB2 driver logs
# (tb2-repeats-driver.out, tb2-headtohead-driver.out). Prints key=value lines and exits 0 if the
# window is open for at least min_window_sec, else exits 4.
check_window() {
  local min_sec=${1:-0}
  local self_pid=$$
  "$PY" -I - "$B/logs" "$min_sec" "$self_pid" <<'PY'
import datetime as dt
import os
import re
import subprocess
import sys
from pathlib import Path

logs_dir = Path(sys.argv[1])
min_sec = int(sys.argv[2])
self_pid = int(sys.argv[3])


def parse_iso(ts: str) -> dt.datetime | None:
    s = ts.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        parsed = dt.datetime.fromisoformat(s)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.timezone.utc)
    return parsed.astimezone(dt.timezone.utc)


now_override = os.environ.get("INVBENCH_NOW_UTC", "").strip()
now = parse_iso(now_override) if now_override else dt.datetime.now(dt.timezone.utc)
if now is None:
    print("WINDOW_STATE=CLOSED")
    print(f"WINDOW_REASON=invalid INVBENCH_NOW_UTC: {now_override}")
    sys.exit(4)


def read_ps() -> list[tuple[int, int, str]]:
    ps_file = os.environ.get("INVBENCH_PS_FILE", "").strip()
    if ps_file:
        text = Path(ps_file).read_text(encoding="utf-8", errors="replace") if Path(ps_file).is_file() else ""
    else:
        proc = subprocess.run(
            ["ps", "-eo", "pid=,ppid=,args="],
            capture_output=True, text=True, timeout=15,
        )
        text = proc.stdout if proc.returncode == 0 else ""
    rows: list[tuple[int, int, str]] = []
    for line in text.splitlines():
        m = re.match(r"^\s*(\d+)\s+(\d+)\s+(.*)$", line)
        if m:
            rows.append((int(m.group(1)), int(m.group(2)), m.group(3)))
    return rows


rows = read_ps()
children: dict[int, list[int]] = {}
for pid, ppid, _ in rows:
    children.setdefault(ppid, []).append(pid)

# Collect our own process subtree so we never treat our own compare.sh / harbor children as foreign.
own_tree: set[int] = set()
stack = [self_pid]
while stack:
    p = stack.pop()
    if p not in own_tree:
        own_tree.add(p)
        stack.extend(children.get(p, []))

reasons: list[str] = []
repeats_alive = False
h2h_alive = False
ci_busy = False

for pid, _, args in rows:
    if pid in own_tree:
        continue
    if re.search(r"(^|/)Runner\.Worker(\s|$)", args):
        ci_busy = True
    if re.search(r"(^|[\s/])tb2-repeats\.sh(\s|$)", args):
        repeats_alive = True
    if re.search(r"(^|[\s/])tb2-headtohead\.sh(\s|$)", args):
        h2h_alive = True
    if re.search(r"(^|[\s/])(bench/compare\.sh|bench/run\.sh)(\s|$)", args):
        reasons.append(f"another rig script is running (pid {pid})")
    elif re.search(r"(^|[\s/])harbor\s+run(\s|$)", args):
        reasons.append(f"another harbor run is active (pid {pid})")

# Check TB2 filter container (invbench-filter, separate from SWE-bench's invbench-filter-swebv).
docker_bin = os.environ.get("INVBENCH_DOCKER_BIN", "docker")
if docker_bin != "none":
    try:
        dk = subprocess.run(
            [docker_bin, "inspect", "-f", "{{.State.Running}}", "invbench-filter"],
            capture_output=True, text=True, timeout=10,
        )
        if dk.returncode == 0 and dk.stdout.strip() == "true":
            reasons.append("TB2 filter container invbench-filter is running")
    except (OSError, subprocess.SubprocessError):
        pass


def parse_repeats_log(path: Path) -> tuple[str, dt.datetime | None]:
    if not path.is_file():
        return "unknown", None
    state = "unknown"
    wait_until: dt.datetime | None = None
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        s = line.strip()
        m = re.match(r"^run\s+\d+\s+waits for\s+(\S+)$", s)
        if m:
            state = "waiting"
            wait_until = parse_iso(m.group(1))
            continue
        if re.match(r"^run\s+\d+\s+start\s+", s):
            state = "active"
            wait_until = None
            continue
        if re.match(r"^run\s+\d+\s+end\s+", s):
            state = "idle"
            wait_until = None
            continue
    return state, wait_until


def parse_h2h_log(path: Path) -> tuple[str, dt.datetime | None, dt.datetime | None]:
    if not path.is_file():
        return "unknown", None, None
    state = "unknown"
    wait_until: dt.datetime | None = None
    first_earliest: dt.datetime | None = None
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        s = line.strip()
        mf = re.search(r"first run\s+(\S+)\s+at the earliest", s)
        if mf:
            first_earliest = parse_iso(mf.group(1))
            if state == "unknown":
                state = "pre_wait"
            continue
        mw = re.match(r"^run\s+\S+\s+waits for\s+(\S+)$", s)
        if mw:
            state = "waiting"
            wait_until = parse_iso(mw.group(1))
            continue
        if re.match(r"^(?:smoke|run\s+\S+|drift)\s+start\b", s):
            state = "active"
            wait_until = None
            continue
        if re.match(r"^(?:smoke\s+(?:ok|FAILED)|run\s+\S+\s+end|drift\s+end|head-to-head\s+done)\b", s):
            state = "idle"
            wait_until = None
            continue
    return state, wait_until, first_earliest


deadlines: list[tuple[dt.datetime, str]] = []

if repeats_alive:
    r_state, r_until = parse_repeats_log(logs_dir / "tb2-repeats-driver.out")
    if r_state == "waiting" and r_until is not None:
        if r_until <= now:
            reasons.append(f"tb2-repeats.sh wait deadline {r_until.strftime('%Y-%m-%dT%H:%M:%SZ')} already reached")
        else:
            deadlines.append((r_until, "tb2-repeats.sh"))
    else:
        reasons.append(f"tb2-repeats.sh is alive and not parked in 'waits for' (state={r_state})")

if h2h_alive:
    h_state, h_until, h_first = parse_h2h_log(logs_dir / "tb2-headtohead-driver.out")
    if h_state == "waiting" and h_until is not None:
        if h_until <= now:
            reasons.append(f"tb2-headtohead.sh wait deadline {h_until.strftime('%Y-%m-%dT%H:%M:%SZ')} already reached")
        else:
            deadlines.append((h_until, "tb2-headtohead.sh"))
    elif h_state == "pre_wait" and repeats_alive:
        # tb2-headtohead.sh sleeps in `while pgrep -f tb2-repeats.sh` until repeats exit; its
        # start cannot precede tb2-repeats.sh's next run, and is bounded below by h_first.
        if h_first is not None and h_first > now:
            deadlines.append((h_first, "tb2-headtohead.sh (earliest)"))
    elif h_state == "pre_wait" and not repeats_alive:
        # tb2-repeats.sh has exited; tb2-headtohead.sh wakes within 300 s and starts at h_first.
        if h_first is not None and h_first > now:
            deadlines.append((h_first, "tb2-headtohead.sh (earliest)"))
        else:
            reasons.append("tb2-headtohead.sh is waking up now (tb2-repeats.sh exited and first_run reached)")
    else:
        reasons.append(f"tb2-headtohead.sh is alive and not parked in 'waits for' (state={h_state})")

deadline_dt: dt.datetime | None = None
deadline_src = "none"
remaining_sec: int | None = None
if deadlines:
    deadline_dt, deadline_src = min(deadlines, key=lambda x: x[0])
    remaining_sec = int((deadline_dt - now).total_seconds())
    if remaining_sec < min_sec:
        reasons.append(
            f"only {remaining_sec}s ({remaining_sec / 3600:.2f}h) until {deadline_src} at "
            f"{deadline_dt.strftime('%Y-%m-%dT%H:%M:%SZ')} (need >= {min_sec}s)"
        )

state_out = "CLOSED" if reasons else "OPEN"
print(f"WINDOW_STATE={state_out}")
print(f"WINDOW_NOW={now.strftime('%Y-%m-%dT%H:%M:%SZ')}")
print(f"WINDOW_CI_BUSY={1 if ci_busy else 0}")
print(f"WINDOW_REPEATS_ALIVE={1 if repeats_alive else 0}")
print(f"WINDOW_H2H_ALIVE={1 if h2h_alive else 0}")
print(f"WINDOW_DEADLINE={deadline_dt.strftime('%Y-%m-%dT%H:%M:%SZ') if deadline_dt else 'unbounded'}")
print(f"WINDOW_DEADLINE_SOURCE={deadline_src}")
print(f"WINDOW_REMAINING_SEC={remaining_sec if remaining_sec is not None else -1}")
print(f"WINDOW_REASON={'; '.join(reasons) if reasons else 'ok'}")
sys.exit(0 if state_out == "OPEN" else 4)
PY
}

# Stop only exact descendant PIDs of a child job (never by global pattern!).
stop_child_tree() {
  local root_pid=$1
  local grace=${2:-$STOP_GRACE_SEC}
  "$PY" -I - "$root_pid" "$grace" <<'PY'
import os
import re
import signal
import subprocess
import sys
import time

root_pid = int(sys.argv[1])
grace = max(0, int(sys.argv[2]))


def descendants(root: int) -> list[tuple[int, str]]:
    proc = subprocess.run(["ps", "-eo", "pid=,ppid=,args="], capture_output=True, text=True, timeout=15)
    children: dict[int, list[int]] = {}
    args_by: dict[int, str] = {}
    for line in proc.stdout.splitlines():
        m = re.match(r"^\s*(\d+)\s+(\d+)\s+(.*)$", line)
        if not m:
            continue
        p, pp, a = int(m.group(1)), int(m.group(2)), m.group(3)
        children.setdefault(pp, []).append(p)
        args_by[p] = a
    order: list[int] = []
    queue = [root]
    seen = {root}
    while queue:
        cur = queue.pop(0)
        order.append(cur)
        for ch in children.get(cur, []):
            if ch not in seen:
                seen.add(ch)
                queue.append(ch)
    return [(p, args_by.get(p, "")) for p in order if p in args_by]


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def send(pid: int, sig: int) -> None:
    try:
        os.kill(pid, sig)
    except OSError:
        pass


tree = descendants(root_pid)
harbors = [p for p, a in tree if p != root_pid and re.search(r"(^|[\s/])harbor\s+run(\s|$)", a)]
if harbors:
    for p in harbors:
        send(p, signal.SIGTERM)
else:
    for p, _ in reversed(tree):
        send(p, signal.SIGTERM)

deadline = time.monotonic() + grace
while time.monotonic() < deadline and alive(root_pid):
    time.sleep(0.5)

if alive(root_pid):
    for p, _ in reversed(descendants(root_pid)):
        send(p, signal.SIGTERM)
    deadline2 = time.monotonic() + min(10, max(2, grace // 3))
    while time.monotonic() < deadline2 and alive(root_pid):
        time.sleep(0.5)
PY
}

# Run a command in the background under a strict TB2 watchdog. Exits 4 if the watchdog trips.
ACTIVE_CHILD_PID=""
WATCHDOG_PID=""
STOP_SIGNAL_RC=0
WATCHDOG_TRIP_FILE=""

cleanup_watchdog() {
  if [[ -n $WATCHDOG_PID ]]; then
    kill -TERM "$WATCHDOG_PID" 2>/dev/null || true
    wait "$WATCHDOG_PID" 2>/dev/null || true
    WATCHDOG_PID=""
  fi
  if [[ -n $WATCHDOG_TRIP_FILE && -f $WATCHDOG_TRIP_FILE ]]; then
    rm -f "$WATCHDOG_TRIP_FILE"
  fi
  WATCHDOG_TRIP_FILE=""
}

on_signal() {
  STOP_SIGNAL_RC=$1
  if [[ -n $ACTIVE_CHILD_PID ]]; then
    log "signal received (exit $STOP_SIGNAL_RC): stopping child PID $ACTIVE_CHILD_PID cleanly"
    stop_child_tree "$ACTIVE_CHILD_PID" "$STOP_GRACE_SEC" || true
  fi
  if [[ -n $WATCHDOG_PID ]]; then
    kill -TERM "$WATCHDOG_PID" 2>/dev/null || true
  fi
}

trap 'on_signal 129' HUP
trap 'on_signal 130' INT
trap 'on_signal 143' TERM

run_guarded() {
  local desc=$1
  shift
  WATCHDOG_TRIP_FILE=$(mktemp)
  rm -f "$WATCHDOG_TRIP_FILE"

  low_prio "$@" &
  ACTIVE_CHILD_PID=$!
  log "$desc started (PID $ACTIVE_CHILD_PID; watchdog polls every ${WATCHDOG_POLL_SEC}s, stop margin ${STOP_BEFORE_TB2_SEC}s)"

  (
    sleep_pid=""
    trap 'if [[ -n $sleep_pid ]]; then kill -TERM "$sleep_pid" 2>/dev/null || true; fi; exit 0' TERM INT
    while kill -0 "$ACTIVE_CHILD_PID" 2>/dev/null; do
      sleep "$WATCHDOG_POLL_SEC" &
      sleep_pid=$!
      wait "$sleep_pid" 2>/dev/null || true
      sleep_pid=""
      kill -0 "$ACTIVE_CHILD_PID" 2>/dev/null || break
      w_rc=0
      w_out=$(check_window "$STOP_BEFORE_TB2_SEC") || w_rc=$?
      if (( w_rc != 0 )); then
        reason=$(printf '%s\n' "$w_out" | sed -n 's/^WINDOW_REASON=//p' | head -n 1)
        printf '%s\n' "$reason" >"$WATCHDOG_TRIP_FILE"
        log "WATCHDOG: TB2 window closed during $desc ($reason); stopping child PID $ACTIVE_CHILD_PID"
        stop_child_tree "$ACTIVE_CHILD_PID" "$STOP_GRACE_SEC" || true
        break
      fi
    done
  ) &
  WATCHDOG_PID=$!

  local child_rc=0
  while :; do
    if wait "$ACTIVE_CHILD_PID"; then child_rc=0; else child_rc=$?; fi
    if (( child_rc > 128 )) && kill -0 "$ACTIVE_CHILD_PID" 2>/dev/null; then continue; fi
    break
  done
  ACTIVE_CHILD_PID=""

  local tripped_reason=""
  if [[ -f $WATCHDOG_TRIP_FILE ]]; then
    tripped_reason=$(cat "$WATCHDOG_TRIP_FILE")
  fi
  cleanup_watchdog

  if [[ -n $tripped_reason ]]; then
    log "$desc stopped by TB2 window watchdog (child exit $child_rc): $tripped_reason"
    return 4
  fi
  if (( STOP_SIGNAL_RC != 0 )); then
    log "$desc stopped by signal (child exit $child_rc)"
    return "$STOP_SIGNAL_RC"
  fi
  return "$child_rc"
}

# ------------------------------------------------------------------------------------ mode: check-window
if [[ $MODE == check-window ]]; then
  min_w="${MIN_WINDOW_OVERRIDE:-0}"
  w_rc=0
  w_out=$(check_window "$min_w") || w_rc=$?
  printf '%s\n' "$w_out"
  exit "$w_rc"
fi

# ------------------------------------------------------------------------------------ preflight checks
git -C "$RIG_REPO" rev-parse --git-dir >/dev/null 2>&1 || die "rig checkout not found at $RIG_REPO"
[[ -x $RIG_DIR/compare.sh && -x $RIG_DIR/run.sh ]] || die "rig scripts missing under $RIG_DIR"
[[ -f $RIG_DIR/versions.env ]] || die "versions.env missing under $RIG_DIR"
[[ -f $RIG_DIR/datasets/swe-bench-verified.json ]] || die "swe-bench-verified.json missing under $RIG_DIR/datasets"
[[ -n $SPLITS && -f $SPLITS ]] || die "splits file swebv-heldout.json not found (pass --splits PATH or install at $B/state/swebv-heldout.json)"

# Verify rig checkout is pinned at RIG_PIN with clean bench/.
actual_rig_head=$(git -C "$RIG_REPO" rev-parse HEAD 2>/dev/null || true)
[[ $actual_rig_head == "$RIG_PIN" ]] || die "rig-runs ($RIG_REPO) is at '$actual_rig_head', expected pin '$RIG_PIN'"
git -C "$RIG_REPO" diff --quiet HEAD -- bench || die "rig-runs ($RIG_REPO) has uncommitted changes under bench/ against $RIG_PIN"

# Verify Claude Code and Droid versions match the TB2 repeats' versions.env.
cc_ver=$(sed -n 's/^CLAUDE_CODE_VERSION=\([^[:space:]#]*\).*/\1/p' "$RIG_DIR/versions.env" | head -n 1)
droid_ver=$(sed -n 's/^DROID_VERSION=\([^[:space:]#]*\).*/\1/p' "$RIG_DIR/versions.env" | head -n 1)
[[ $cc_ver == "$EXPECTED_CC_VERSION" ]] || die "versions.env CLAUDE_CODE_VERSION='$cc_ver', expected '$EXPECTED_CC_VERSION'"
[[ $droid_ver == "$EXPECTED_DROID_VERSION" ]] || die "versions.env DROID_VERSION='$droid_ver', expected '$EXPECTED_DROID_VERSION'"

# Validate the splits file's invariants, pin match, and smoke-task disjointness; load the sample's IDs (30 or more).
SAMPLE_TASKS=()
while IFS= read -r task_id; do
  if [[ -n $task_id ]]; then SAMPLE_TASKS+=("$task_id"); fi
done < <("$PY" -I - "$SPLITS" "$RIG_DIR/datasets/swe-bench-verified.json" "${SMOKE_TASKS[@]}" <<'PY'
import hashlib
import json
import sys
from pathlib import Path

splits_path = Path(sys.argv[1])
pin_path = Path(sys.argv[2])
smoke = sys.argv[3:]

data = json.loads(splits_path.read_text(encoding="utf-8"))
pin = json.loads(pin_path.read_text(encoding="utf-8"))

sample = data.get("sample")
excluded = data.get("excluded")
seed = data.get("seed")
dataset = data.get("dataset") or {}

if not isinstance(sample, list) or len(set(sample)) != len(sample):
    sys.exit("splits error: 'sample' must be a list of unique task IDs")
if len(sample) < 30:
    sys.exit("splits error: 'sample' must hold at least 30 unique task IDs (bench/h2h_report.py rests no BEST on fewer)")
if sample != sorted(sample):
    sys.exit("splits error: 'sample' must be sorted alphabetically")
if not isinstance(excluded, dict):
    sys.exit("splits error: 'excluded' must be an object")
overlap = sorted(set(sample) & set(excluded))
if overlap:
    sys.exit(f"splits error: sample overlaps excluded on {overlap[:5]}")
if isinstance(seed, dict) and isinstance(seed.get("text"), str) and isinstance(seed.get("sha256"), str):
    actual = hashlib.sha256(seed["text"].encode("utf-8")).hexdigest()
    if actual != seed["sha256"]:
        sys.exit(f"splits error: seed.sha256 {seed['sha256']} != sha256(seed.text) {actual}")
else:
    sys.exit("splits error: missing seed.text or seed.sha256")
if dataset.get("version") != pin.get("version"):
    sys.exit(f"splits error: dataset.version {dataset.get('version')} != rig pin {pin.get('version')}")

bad_smoke = [t for t in smoke if t in sample]
if bad_smoke:
    sys.exit(f"splits error: smoke task(s) inside held-out sample: {bad_smoke}")
missing_excl = [t for t in smoke if t not in excluded]
if missing_excl:
    sys.exit(f"splits error: smoke task(s) not listed in excluded: {missing_excl}")

for iid in sample:
    print(iid)
PY
)
SAMPLE_SIZE=$("$PY" -I -c 'import json, sys; print(len(json.load(open(sys.argv[1], encoding="utf-8"))["sample"]))' "$SPLITS")
(( ${#SAMPLE_TASKS[@]} >= 30 && ${#SAMPLE_TASKS[@]} == SAMPLE_SIZE )) \
  || die "failed to load the $SAMPLE_SIZE held-out tasks of $SPLITS (got ${#SAMPLE_TASKS[@]})"

SAMPLE_TASK_ARGS=()
for t in "${SAMPLE_TASKS[@]}"; do SAMPLE_TASK_ARGS+=(--task "$t"); done
SMOKE_TASK_ARGS=()
for t in "${SMOKE_TASKS[@]}"; do SMOKE_TASK_ARGS+=(--task "$t"); done
PULL_TASK_ARGS=("${SMOKE_TASK_ARGS[@]}" "${SAMPLE_TASK_ARGS[@]}")
PULL_COUNT=$(( ${#SMOKE_TASKS[@]} + ${#SAMPLE_TASKS[@]} ))
MODEL_SLUG="${MODEL//\//-}"

# Mode-specific minimum window default.
case $MODE in
  dry-run) DEFAULT_MIN_WINDOW=0 ;;
  pull)    DEFAULT_MIN_WINDOW=1200 ;;   # 20 min
  smoke)   DEFAULT_MIN_WINDOW=1800 ;;   # 30 min
  run)     DEFAULT_MIN_WINDOW=14400 ;;  # 4 h
esac
MIN_WINDOW_SEC="${MIN_WINDOW_OVERRIDE:-$DEFAULT_MIN_WINDOW}"

# ------------------------------------------------------------------------------------ smoke check & estimate
# Verifies all 3 harnesses' smoke jobs finished cleanly with expected versions/commit, and prints
# measured per-task time & cost plus projected 1-run and 3-run totals. Exits 0 if ok, 3 if not.
smoke_verify_and_estimate() {
  local label=$1
  local rem_sec=${2:--1}
  "$PY" -I - "$B" "$label" "$MODEL_SLUG" "${NEW_IA:0:12}" "$EXPECTED_CC_VERSION" \
    "$EXPECTED_DROID_VERSION" "${#SMOKE_TASKS[@]}" "${#SAMPLE_TASKS[@]}" "$rem_sec" "${HARNESSES[@]}" <<'PY'
import datetime as dt
import glob
import json
import statistics
import sys
from collections import defaultdict
from pathlib import Path

bench_root = Path(sys.argv[1])
label = sys.argv[2]
model_slug = sys.argv[3]
ia_short = sys.argv[4]
cc_ver = sys.argv[5]
droid_ver = sys.argv[6]
want_trials = int(sys.argv[7])
n_sample = int(sys.argv[8])
rem_sec = int(sys.argv[9])
harnesses = sys.argv[10:]

expected_ver = {
    "invincible-agent": ia_short,
    "claude-code": cc_ver,
    "droid": droid_ver,
}


def parse_ts(s: str | None) -> dt.datetime | None:
    if not s:
        return None
    s = s[:-1] + "+00:00" if s.endswith("Z") else s
    try:
        return dt.datetime.fromisoformat(s)
    except ValueError:
        return None


def span(obj: dict | None) -> float | None:
    if not isinstance(obj, dict):
        return None
    s, e = parse_ts(obj.get("started_at")), parse_ts(obj.get("finished_at"))
    return max(0.0, (e - s).total_seconds()) if (s and e) else None


def fmt_dur(sec: float | None) -> str:
    if sec is None:
        return "n/a"
    m, s = divmod(int(round(sec)), 60)
    h, m = divmod(m, 60)
    if h:
        return f"{h}h {m:02d}m"
    if m:
        return f"{m}m {s:02d}s"
    return f"{s}s"


ledger_path = bench_root / "state" / f"spend-{label}.jsonl"
costs: dict[tuple[str, str], float] = defaultdict(float)
seen_cost: set[tuple[str, str]] = set()
if ledger_path.is_file():
    for line in ledger_path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            continue
        if rec.get("job") and rec.get("trial") and rec.get("cost_usd") is not None:
            k = (str(rec["job"]), str(rec["trial"]))
            costs[k] += float(rec["cost_usd"])
            seen_cost.add(k)

all_ok = True
rows = []
for h in harnesses:
    job_name = f"{label}__{h}__{model_slug}__named{want_trials}"
    job_dir = bench_root / "jobs" / job_name
    if not job_dir.is_dir():
        print(f"smoke {h}: MISSING job directory {job_dir}")
        all_ok = False
        continue
    job_res_p = job_dir / "result.json"
    job_wall = span(json.loads(job_res_p.read_text(encoding="utf-8"))) if job_res_p.is_file() else None
    trial_files = sorted(glob.glob(str(job_dir / "*__*" / "result.json")))
    ok_count = 0
    pass_count = 0
    trial_secs: list[float] = []
    agent_secs: list[float] = []
    job_cost = 0.0
    cost_found = 0
    for rp in trial_files:
        r = json.loads(Path(rp).read_text(encoding="utf-8"))
        ver = str((r.get("agent_info") or {}).get("version") or "")
        exc = (r.get("exception_info") or {}).get("exception_type")
        vres = r.get("verifier_result")
        ver_ok = expected_ver[h] in ver
        fine = (not exc) and (vres is not None) and bool(r.get("finished_at")) and ver_ok
        print(
            f"smoke {h} {r.get('task_name')}: {'ok' if fine else 'NOT OK'} "
            f"(version {ver!r}, error {exc})"
        )
        ok_count += int(fine)
        reward = ((vres or {}).get("rewards") or {}).get("reward")
        if reward is not None and float(reward) >= 1.0:
            pass_count += 1
        ts = span(r)
        if ts is not None:
            trial_secs.append(ts)
        asec = span(r.get("agent_execution"))
        if asec is not None:
            agent_secs.append(asec)
        tname = str(r.get("trial_name") or Path(rp).parent.name)
        if (job_name, tname) in seen_cost:
            job_cost += costs[(job_name, tname)]
            cost_found += 1
    if ok_count != want_trials:
        all_ok = False
    rows.append({
        "harness": h,
        "ok": ok_count,
        "passed": pass_count,
        "trial_secs": trial_secs,
        "agent_secs": agent_secs,
        "job_wall": job_wall,
        "cost": job_cost if cost_found == want_trials else None,
        "cost_found": cost_found,
    })

print("")
print(f"=== Smoke Time & Cost Estimate ({want_trials} tasks x {len(harnesses)} harnesses, off-peak) ===")
print("| Harness | Trials OK | Passed | Mean trial | Median agent | Job wall | Smoke USD | USD/task |")
print("|---|---:|---:|---:|---:|---:|---:|---:|")
per_task_walls: list[float] = []
per_task_costs: list[float] = []
for row in rows:
    mean_t = statistics.fmean(row["trial_secs"]) if row["trial_secs"] else None
    med_a = statistics.median(row["agent_secs"]) if row["agent_secs"] else None
    per_task_w = (row["job_wall"] / want_trials) if row["job_wall"] else mean_t
    if per_task_w is not None:
        per_task_walls.append(per_task_w)
    cost_s = f"${row['cost']:.4f}" if row["cost"] is not None else f"n/a ({row['cost_found']}/{want_trials})"
    usd_t = (row["cost"] / want_trials) if row["cost"] is not None else None
    if usd_t is not None:
        per_task_costs.append(usd_t)
    usd_t_s = f"${usd_t:.4f}" if usd_t is not None else "n/a"
    print(
        f"| {row['harness']} | {row['ok']}/{want_trials} | {row['passed']}/{want_trials} | "
        f"{fmt_dur(mean_t)} | {fmt_dur(med_a)} | {fmt_dur(row['job_wall'])} | {cost_s} | {usd_t_s} |"
    )

if len(per_task_walls) == len(harnesses):
    slowest_per_task = max(per_task_walls)
    run1_wall = slowest_per_task * n_sample
    run1_wall_ci = run1_wall * 1.25
    run3_wall = run1_wall * 3
    run3_wall_ci = run1_wall_ci * 3
    print(f"Projected 1 run  ({n_sample} tasks x 3 harnesses = {n_sample * 3} trials): "
          f"~{fmt_dur(run1_wall)} off-peak (~{fmt_dur(run1_wall_ci)} with +25% CI holds)")
    print(f"Projected 3 runs ({n_sample * 3} tasks x 3 harnesses = {n_sample * 9} trials): "
          f"~{fmt_dur(run3_wall)} off-peak (~{fmt_dur(run3_wall_ci)} with +25% CI holds)")
    if rem_sec >= 0:
        fits = run1_wall_ci <= rem_sec
        print(f"Current TB2 window remaining: {fmt_dur(rem_sec)} -> "
              f"1 run {'FITS' if fits else 'DOES NOT FIT comfortably'} before next TB2 start")

if len(per_task_costs) == len(harnesses):
    usd_per_task_all3 = sum(per_task_costs)
    print(f"Projected off-peak cost: ${usd_per_task_all3:.4f}/task (all 3 harnesses) -> "
          f"1 run ~${usd_per_task_all3 * n_sample:.2f}, 3 runs ~${usd_per_task_all3 * n_sample * 3:.2f}")
else:
    print("Projected off-peak cost: incomplete ledger coverage (check spend ledger)")

sys.exit(0 if all_ok else 3)
PY
}

# ------------------------------------------------------------------------------------ resume planner
# Inspects existing part jobs for one logical run (<run_label> and <run_label>-p2, -p3, ...),
# counts completed trials per harness (finished_at non-null and exception_type != CancelledError),
# checks for duplicates, and writes JSON describing fresh / resume / complete status and each
# harness's exact remaining tasks.
inspect_run_parts() {
  local run_label=$1
  local out_json=$2
  "$PY" -I - "$B/jobs" "$run_label" "$MODEL_SLUG" "$SPLITS" "$out_json" "${HARNESSES[@]}" <<'PY'
import json
import re
import sys
from pathlib import Path

jobs_dir = Path(sys.argv[1])
run_label = sys.argv[2]
model_slug = sys.argv[3]
splits_path = Path(sys.argv[4])
out_path = Path(sys.argv[5])
harnesses = sys.argv[6:]

sample = json.loads(splits_path.read_text(encoding="utf-8"))["sample"]
sample_set = set(sample)

max_part = 0
per_harness: dict[str, dict] = {}
errors: list[str] = []

for h in harnesses:
    p1_re = re.compile(rf"^{re.escape(run_label)}__{re.escape(h)}__{re.escape(model_slug)}__named\d+$")
    pk_re = re.compile(rf"^{re.escape(run_label)}-p(\d+)__{re.escape(h)}__{re.escape(model_slug)}__named\d+$")
    parts: list[tuple[int, Path]] = []
    if jobs_dir.is_dir():
        for entry in sorted(jobs_dir.iterdir()):
            if not entry.is_dir():
                continue
            if p1_re.match(entry.name):
                parts.append((1, entry))
            else:
                m = pk_re.match(entry.name)
                if m:
                    pnum = int(m.group(1))
                    if pnum >= 2:
                        parts.append((pnum, entry))
    parts.sort(key=lambda x: (x[0], x[1].name))
    if parts:
        max_part = max(max_part, parts[-1][0])

    completed: dict[str, str] = {}
    cancelled_only: set[str] = set()
    duplicates: list[str] = []

    for _, pdir in parts:
        for tdir in sorted(p for p in pdir.iterdir() if p.is_dir()):
            rp = tdir / "result.json"
            if not rp.is_file():
                continue
            try:
                res = json.loads(rp.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if not isinstance(res, dict):
                continue
            raw_task = str(res.get("task_name") or tdir.name.rsplit("__", 1)[0])
            iid = raw_task.rsplit("/", 1)[-1]
            if iid not in sample_set:
                continue
            exc = (res.get("exception_info") or {}).get("exception_type")
            finished = bool(res.get("finished_at")) and exc != "CancelledError"
            if finished:
                if iid in completed:
                    duplicates.append(f"{iid} ({completed[iid]} vs {pdir.name})")
                else:
                    completed[iid] = pdir.name
            else:
                cancelled_only.add(iid)

    if duplicates:
        errors.append(f"{run_label}/{h}: duplicate completed trial(s) across parts: {', '.join(duplicates[:5])}")

    remaining = [t for t in sample if t not in completed]
    per_harness[h] = {
        "parts": [str(pdir) for _, pdir in parts],
        "part_names": [pdir.name for _, pdir in parts],
        "done": len(completed),
        "remaining_count": len(remaining),
        "remaining": remaining,
        "cancelled_or_unfinished": len(cancelled_only - set(completed)),
    }

if errors:
    for e in errors:
        print(f"[swebv] error: {e}", file=sys.stderr)
    sys.exit(2)

if max_part == 0:
    status = "fresh"
    next_part = 1
    part_label = run_label
elif all(per_harness[h]["remaining_count"] == 0 for h in harnesses):
    status = "complete"
    next_part = max_part
    part_label = run_label
else:
    status = "resume"
    next_part = max_part + 1
    part_label = f"{run_label}-p{next_part}"

plan = {
    "run_label": run_label,
    "status": status,
    "max_part": max_part,
    "next_part": next_part,
    "part_label": part_label,
    "harnesses": per_harness,
}
out_path.write_text(json.dumps(plan, indent=2) + "\n", encoding="utf-8")
PY
}

# Launch a resumed part side by side: one shared invbench-filter-swebv and one spend ledger,
# passing each harness ONLY its own remaining tasks (--concurrency 1 per harness).
run_resumed_part() {
  local part_label=$1
  local plan_json=$2
  local runner
  runner=$(mktemp)
  cat >"$runner" <<'RUNNER_EOF'
#!/usr/bin/env bash
set -euo pipefail
RIG_DIR=$1
BENCH_ROOT=$2
MODEL=$3
MODEL_SLUG=$4
PART_LABEL=$5
PLAN_JSON=$6
PY=$7

export BENCH_ROOT
export INVBENCH_SPEND_LEDGER="$BENCH_ROOT/state/spend-$PART_LABEL.jsonl"
export INVBENCH_SPEND_CAP_FILE="$BENCH_ROOT/state/spend-$PART_LABEL-cap.json"

FILTER_UP=0
CHILD_PIDS=()

# shellcheck disable=SC2329
cleanup_all() {
  if (( FILTER_UP )); then
    "$RIG_DIR/filter.sh" down >&2 || true
    FILTER_UP=0
  fi
}

# shellcheck disable=SC2329
on_term() {
  local pid
  for pid in ${CHILD_PIDS[@]+"${CHILD_PIDS[@]}"}; do
    kill -TERM "$pid" 2>/dev/null || true
  done
  for pid in ${CHILD_PIDS[@]+"${CHILD_PIDS[@]}"}; do
    wait "$pid" 2>/dev/null || true
  done
  exit 143
}

trap cleanup_all EXIT
trap on_term HUP INT TERM

if [[ ${INVBENCH_BLOCK_BENCHMARK:-0} == 1 ]]; then
  "$RIG_DIR/filter.sh" up >&2 || exit 2
  FILTER_UP=1
  mkdir -p "$BENCH_ROOT/logs"
  if ! "$RIG_DIR/filter.sh" test 2>&1 | tee "$BENCH_ROOT/logs/$PART_LABEL-filter-test.log" >&2; then
    echo "[swebv] error: filter failed its tests (logs/$PART_LABEL-filter-test.log)" >&2
    exit 2
  fi
  export INVBENCH_FILTER_OWNED=1
fi

HARNESS_LIST=()
while IFS= read -r h; do
  if [[ -n $h ]]; then HARNESS_LIST+=("$h"); fi
done < <("$PY" -I - "$PLAN_JSON" <<'PY'
import json, sys
plan = json.load(open(sys.argv[1], encoding="utf-8"))
for h, info in plan["harnesses"].items():
    if info["remaining"]:
        print(h)
PY
)

JOB_JSONS=()
for h in "${HARNESS_LIST[@]}"; do
  TASK_ARGS=()
  while IFS= read -r tid; do
    if [[ -n $tid ]]; then TASK_ARGS+=(--task "$tid"); fi
  done < <("$PY" -I - "$PLAN_JSON" "$h" <<'PY'
import json, sys
plan = json.load(open(sys.argv[1], encoding="utf-8"))
for tid in plan["harnesses"][sys.argv[2]]["remaining"]:
    print(tid)
PY
  )
  count=$(( ${#TASK_ARGS[@]} / 2 ))
  jname="${PART_LABEL}__${h}__${MODEL_SLUG}__named${count}"
  JOB_JSONS+=("$BENCH_ROOT/results/${jname}.json")
  "$RIG_DIR/run.sh" "$h" "$MODEL" "${TASK_ARGS[@]}" --concurrency 1 --job-name "$jname" &
  CHILD_PIDS+=("$!")
done

status=0
for pid in "${CHILD_PIDS[@]}"; do
  if ! wait "$pid"; then
    rc=$?
    if (( status == 0 )); then status=$rc; fi
  fi
done

existing=()
for jf in "${JOB_JSONS[@]}"; do
  if [[ -f $jf ]]; then existing+=("$jf"); fi
done
if (( ${#existing[@]} )); then
  PYTHONPATH="$RIG_DIR" "$PY" -m invbench.summarize --table "${existing[@]}" || true
fi
exit "$status"
RUNNER_EOF
  chmod 0700 "$runner"

  local rc=0
  run_guarded "resumed part ($part_label)" env \
    INVBENCH_JOB_CAP_USD="$RUN_JOB_CAP_USD" \
    INVBENCH_TOTAL_CAP_USD="$RUN_TOTAL_CAP_USD" \
    bash "$runner" "$RIG_DIR" "$B" "$MODEL" "$MODEL_SLUG" "$part_label" "$plan_json" "$PY" || rc=$?
  rm -f "$runner"
  return "$rc"
}

# Print a ready-to-run bench/h2h_report.py command using PART1+PART2 for any multi-part run.
print_report_command() {
  "$PY" -I - "$B/jobs" "$B/state" "$LABEL_PREFIX" "$MODEL_SLUG" "$SPLITS" "$RUNS" "${HARNESSES[@]}" <<'PY'
import re, sys
from pathlib import Path

jobs_dir, state_dir, prefix, model_slug, splits, runs, harnesses = (
    Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3], sys.argv[4], sys.argv[5], int(sys.argv[6]), sys.argv[7:]
)
flags = {"invincible-agent": "--ia", "droid": "--droid", "claude-code": "--claude-code"}
parts_cmd = ["python3 -I bench/h2h_report.py"]
for h in ("invincible-agent", "droid", "claude-code"):
    if h not in harnesses:
        continue
    run_specs: list[str] = []
    for n in range(1, runs + 1):
        rl = f"{prefix}-{n}"
        p1 = re.compile(rf"^{re.escape(rl)}__{re.escape(h)}__{re.escape(model_slug)}__named\d+$")
        pk = re.compile(rf"^{re.escape(rl)}-p(\d+)__{re.escape(h)}__{re.escape(model_slug)}__named\d+$")
        found: list[tuple[int, Path]] = []
        if jobs_dir.is_dir():
            for e in sorted(jobs_dir.iterdir()):
                if not e.is_dir():
                    continue
                if p1.match(e.name):
                    found.append((1, e))
                else:
                    m = pk.match(e.name)
                    if m and int(m.group(1)) >= 2:
                        found.append((int(m.group(1)), e))
        found.sort(key=lambda x: (x[0], x[1].name))
        if found:
            run_specs.append("+".join(str(p) for _, p in found))
    if run_specs:
        parts_cmd.append(f"  {flags[h]} " + " ".join(run_specs))
parts_cmd.append(f"  --splits {splits} --state-dir {state_dir} --expected-runs {runs}")
print(" \\\n".join(parts_cmd))
PY
}

# Wait while GitHub Actions CI is running, re-checking TB2 window on every poll.
wait_for_ci_inside_window() {
  local min_sec=$1
  while :; do
    local w_out w_rc=0
    w_out=$(check_window "$min_sec") || w_rc=$?
    if (( w_rc != 0 )); then
      local reason
      reason=$(printf '%s\n' "$w_out" | sed -n 's/^WINDOW_REASON=//p' | head -n 1)
      die "TB2 window closed while waiting for CI: $reason" 4
    fi
    local ci_busy
    ci_busy=$(printf '%s\n' "$w_out" | sed -n 's/^WINDOW_CI_BUSY=//p' | head -n 1)
    if [[ $ci_busy != 1 ]]; then
      return 0
    fi
    log "CI job (Runner.Worker) active; waiting ${CI_POLL_SEC}s (re-checking TB2 window)"
    sleep "$CI_POLL_SEC"
  done
}

# ------------------------------------------------------------------------------------ dry-run
if [[ $MODE == dry-run ]]; then
  w_rc=0
  w_out=$(check_window "$MIN_WINDOW_SEC") || w_rc=$?
  w_state=$(printf '%s\n' "$w_out" | sed -n 's/^WINDOW_STATE=//p' | head -n 1)
  w_deadline=$(printf '%s\n' "$w_out" | sed -n 's/^WINDOW_DEADLINE=//p' | head -n 1)
  w_reason=$(printf '%s\n' "$w_out" | sed -n 's/^WINDOW_REASON=//p' | head -n 1)

  run_summary=""
  for (( r = 1; r <= RUNS; r++ )); do
    pj=$(mktemp)
    inspect_run_parts "${LABEL_PREFIX}-${r}" "$pj"
    line=$("$PY" -I - "$pj" "${#SAMPLE_TASKS[@]}" <<'PY'
import json, sys
p = json.load(open(sys.argv[1], encoding="utf-8"))
bits = ", ".join(f"{h} {info['done']}/{sys.argv[2]}" for h, info in p["harnesses"].items())
extra = f" -> next {p['part_label']}" if p["status"] == "resume" else ""
print(f"    {p['run_label']}: {p['status']}{extra} ({bits})")
PY
    )
    rm -f "$pj"
    run_summary="${run_summary}${line}"$'\n'
  done

  cat <<EOF
SWE-bench Verified held-out driver (dry-run; spends \$0)
  rig checkout:  $RIG_REPO (pin $RIG_PIN, clean bench/)
  IA commit:     $NEW_IA
  baselines:     claude-code $cc_ver, droid $droid_ver (from bench/versions.env)
  model:         $MODEL (blocked, headless, install cache, peak hold)
  splits:        $SPLITS (${#SAMPLE_TASKS[@]} held-out tasks; 3 smoke tasks excluded)
  smoke tasks:   ${SMOKE_TASKS[*]}
  runs planned:  $RUNS (default 1; pass --runs 3 if smoke estimate, balance and schedule allow)
  run progress:
${run_summary%$'\n'}
  caps:          smoke job=\$${SMOKE_JOB_CAP_USD} total=\$${SMOKE_TOTAL_CAP_USD}; run job=\$${RUN_JOB_CAP_USD} total=\$${RUN_TOTAL_CAP_USD}
  TB2 window:    $w_state (deadline=$w_deadline; $w_reason)

Commands:
  1. Pull/verify/gitcheck/build $PULL_COUNT pinned images (outside task slots, open TB2 window):
       bash ${BASH_SOURCE[0]} --pull --splits $SPLITS
  2. 3-task smoke per harness (outside the sample) + measured time/cost estimate:
       bash ${BASH_SOURCE[0]} --smoke --splits $SPLITS
  3. Full held-out run(s) (verifies smoke + images first; resumes stopped parts; refuses if TB2 window closed):
       bash ${BASH_SOURCE[0]} --run --runs $RUNS --splits $SPLITS
EOF
  if (( REQUIRE_OPEN_WINDOW && w_rc != 0 )); then
    exit 4
  fi
  exit 0
fi

# ------------------------------------------------------------------------------------ root & window check
if [[ ${INVBENCH_ALLOW_NONROOT:-0} != 1 ]] && [[ $(id -u) -ne 0 ]]; then
  die "run as root for --$MODE: the rig lives in $B (root-owned)" 2
fi

w_rc=0
w_out=$(check_window "$MIN_WINDOW_SEC") || w_rc=$?
w_state=$(printf '%s\n' "$w_out" | sed -n 's/^WINDOW_STATE=//p' | head -n 1)
w_deadline=$(printf '%s\n' "$w_out" | sed -n 's/^WINDOW_DEADLINE=//p' | head -n 1)
w_rem=$(printf '%s\n' "$w_out" | sed -n 's/^WINDOW_REMAINING_SEC=//p' | head -n 1)
w_reason=$(printf '%s\n' "$w_out" | sed -n 's/^WINDOW_REASON=//p' | head -n 1)
if (( w_rc != 0 )); then
  die "refusing to start --$MODE: TB2 window is $w_state ($w_reason)" 4
fi
log "TB2 window OPEN (deadline=$w_deadline, remaining=${w_rem}s)"

export INVBENCH_BENCHMARK=swe-bench-verified
export INVBENCH_BLOCK_BENCHMARK=1
export INVBENCH_NONINTERACTIVE=1
export INVBENCH_INSTALL_CACHE=1
export INVBENCH_PEAK_HOLD=1
export INVBENCH_AGENT_REF="$NEW_IA"
export BENCH_ROOT="$B"

# ------------------------------------------------------------------------------------ mode: pull
if [[ $MODE == pull ]]; then
  wait_for_ci_inside_window "$MIN_WINDOW_SEC"
  log "pulling $PULL_COUNT pinned SWE-bench images (${#SMOKE_TASKS[@]} smoke + ${#SAMPLE_TASKS[@]} held-out; per-hour=$PULL_PER_HOUR, keeps 40 Docker Hub headroom)"
  rc=0
  run_guarded "swebv images pull" env PYTHONPATH="$RIG_DIR" "$PY" -m invbench.swebench \
    images pull "${PULL_TASK_ARGS[@]}" --per-hour "$PULL_PER_HOUR" || rc=$?
  (( rc == 0 )) || exit "$rc"

  log "verifying $PULL_COUNT pinned SWE-bench images"
  PYTHONPATH="$RIG_DIR" "$PY" -m invbench.swebench images verify "${PULL_TASK_ARGS[@]}"

  mkdir -p "$B/results"
  log "running gitcheck on $PULL_COUNT pinned SWE-bench images"
  rc=0
  run_guarded "swebv images gitcheck" env PYTHONPATH="$RIG_DIR" "$PY" -m invbench.swebench \
    images gitcheck "${PULL_TASK_ARGS[@]}" --out "$B/results/${LABEL_PREFIX}-gitcheck.json" || rc=$?
  (( rc == 0 )) || exit "$rc"

  log "pre-building $PULL_COUNT SWE-bench task Dockerfiles into cache"
  rc=0
  run_guarded "swebv images build" env PYTHONPATH="$RIG_DIR" "$PY" -m invbench.swebench \
    images build "${PULL_TASK_ARGS[@]}" || rc=$?
  (( rc == 0 )) || exit "$rc"

  log "pull/verify/gitcheck/build complete for $PULL_COUNT tasks (${#SMOKE_TASKS[@]} smoke + ${#SAMPLE_TASKS[@]} held-out)"
  exit 0
fi

# ------------------------------------------------------------------------------------ helper: run smoke
run_smoke() {
  wait_for_ci_inside_window "$MIN_WINDOW_SEC"
  log "smoke start: label=$SMOKE_LABEL tasks=(${SMOKE_TASKS[*]}) IA=$NEW_IA CC=$cc_ver Droid=$droid_ver"
  local rc=0
  run_guarded "smoke ($SMOKE_LABEL)" env \
    INVBENCH_SPEND_LEDGER="$B/state/spend-$SMOKE_LABEL.jsonl" \
    INVBENCH_SPEND_CAP_FILE="$B/state/spend-$SMOKE_LABEL-cap.json" \
    INVBENCH_JOB_CAP_USD="$SMOKE_JOB_CAP_USD" \
    INVBENCH_TOTAL_CAP_USD="$SMOKE_TOTAL_CAP_USD" \
    "$RIG_DIR/compare.sh" "$MODEL" --side-by-side --per-job 1 \
    --label "$SMOKE_LABEL" "${SMOKE_TASK_ARGS[@]}" "${HARNESSES[@]}" || rc=$?
  if (( rc == 4 )); then
    die "smoke stopped by TB2 window watchdog; not continuing" 4
  fi
  log "smoke compare.sh exited $rc; verifying smoke trials and computing time/cost estimate"
  local rem_now=-1 w_now
  if w_now=$(check_window 0); then
    rem_now=$(printf '%s\n' "$w_now" | sed -n 's/^WINDOW_REMAINING_SEC=//p' | head -n 1)
  fi
  if ! smoke_verify_and_estimate "$SMOKE_LABEL" "$rem_now"; then
    die "smoke FAILED ($SMOKE_LABEL): refusing to start the full runs" 3
  fi
  log "smoke ok ($SMOKE_LABEL)"
}

# ------------------------------------------------------------------------------------ mode: smoke
if [[ $MODE == smoke ]]; then
  run_smoke
  exit 0
fi

# ------------------------------------------------------------------------------------ mode: run
# 1. Smoke must pass before any full paid run starts.
smoke_dirs_exist=0
for h in "${HARNESSES[@]}"; do
  if [[ -d "$B/jobs/${SMOKE_LABEL}__${h}__${MODEL_SLUG}__named${#SMOKE_TASKS[@]}" ]]; then
    smoke_dirs_exist=1
    break
  fi
done

if (( FORCE_SMOKE )); then
  run_smoke
elif (( smoke_dirs_exist )); then
  log "found existing smoke job(s) for $SMOKE_LABEL; verifying before starting the full runs"
  if ! smoke_verify_and_estimate "$SMOKE_LABEL" "$w_rem"; then
    die "existing smoke ($SMOKE_LABEL) FAILED verification; fix and re-run with a new --smoke-label" 3
  fi
  log "existing smoke ok ($SMOKE_LABEL)"
else
  log "no smoke found for $SMOKE_LABEL; running 3-task smoke first before any full run"
  run_smoke
fi

# 2. Verify all the sample's pinned SWE-bench images are on the host before starting run 1.
if [[ ${INVBENCH_SKIP_IMAGE_VERIFY:-0} != 1 ]]; then
  log "verifying all ${#SAMPLE_TASKS[@]} pinned SWE-bench task images are present"
  PYTHONPATH="$RIG_DIR" "$PY" -m invbench.swebench images verify "${SAMPLE_TASK_ARGS[@]}" \
    || die "some held-out images are missing; run: bash ${BASH_SOURCE[0]} --pull --splits $SPLITS" 2
fi

mkdir -p "$B/state"
PIN_FILE="$B/state/${LABEL_PREFIX}-pin.txt"
printf '%s swebv-heldout: IA=%s CC=%s Droid=%s rig=%s splits=%s runs=%s\n' \
  "$(date -u +%FT%TZ)" "$NEW_IA" "$cc_ver" "$droid_ver" "$RIG_PIN" "$SPLITS" "$RUNS" \
  | tee -a "$PIN_FILE"

for (( run_idx = 1; run_idx <= RUNS; run_idx++ )); do
  run_label="${LABEL_PREFIX}-${run_idx}"
  plan_json=$(mktemp)
  inspect_run_parts "$run_label" "$plan_json"
  run_status=$("$PY" -I - "$plan_json" <<'PY'
import json, sys
print(json.load(open(sys.argv[1], encoding="utf-8"))["status"])
PY
  )
  if [[ $run_status == complete ]]; then
    log "run $run_idx/$RUNS ($run_label) already complete (${#SAMPLE_TASKS[@]}/${#SAMPLE_TASKS[@]} per harness); skipping"
    rm -f "$plan_json"
    continue
  fi

  # Strict re-check before EVERY run/part (refuses to start or continue if TB2 is active/imminent).
  wait_for_ci_inside_window "$MIN_WINDOW_SEC"
  actual_rig_head=$(git -C "$RIG_REPO" rev-parse HEAD 2>/dev/null || true)
  [[ $actual_rig_head == "$RIG_PIN" ]] || { rm -f "$plan_json"; die "rig-runs moved off pin $RIG_PIN (now $actual_rig_head)" 2; }
  git -C "$RIG_REPO" diff --quiet HEAD -- bench || { rm -f "$plan_json"; die "rig-runs bench/ dirty against $RIG_PIN" 2; }

  rc=0
  if [[ $run_status == fresh ]]; then
    log "run $run_idx/$RUNS start: label=$run_label (${#SAMPLE_TASKS[@]} tasks x 3 harnesses, IA=$NEW_IA)"
    run_guarded "run $run_idx/$RUNS ($run_label)" env \
      INVBENCH_SPEND_LEDGER="$B/state/spend-$run_label.jsonl" \
      INVBENCH_SPEND_CAP_FILE="$B/state/spend-$run_label-cap.json" \
      INVBENCH_JOB_CAP_USD="$RUN_JOB_CAP_USD" \
      INVBENCH_TOTAL_CAP_USD="$RUN_TOTAL_CAP_USD" \
      "$RIG_DIR/compare.sh" "$MODEL" --side-by-side --per-job 1 \
      --label "$run_label" "${SAMPLE_TASK_ARGS[@]}" "${HARNESSES[@]}" || rc=$?
    log "run $run_idx/$RUNS end: label=$run_label exit=$rc"
  else
    part_label=$("$PY" -I - "$plan_json" <<'PY'
import json, sys
print(json.load(open(sys.argv[1], encoding="utf-8"))["part_label"])
PY
    )
    resume_desc=$("$PY" -I - "$plan_json" <<'PY'
import json, sys
p = json.load(open(sys.argv[1], encoding="utf-8"))
print(", ".join(f"{h} {i['remaining_count']} left ({i['done']} done)" for h, i in p["harnesses"].items()))
PY
    )
    log "run $run_idx/$RUNS resume: part=$part_label ($resume_desc)"
    run_resumed_part "$part_label" "$plan_json" || rc=$?
    log "run $run_idx/$RUNS resume end: part=$part_label exit=$rc"
  fi
  rm -f "$plan_json"

  if (( rc == 4 )); then
    die "run $run_idx/$RUNS stopped by TB2 window watchdog; re-run --run in the next open window to resume remaining tasks" 4
  fi
  if (( rc != 0 )); then
    die "run $run_idx/$RUNS ($run_label) failed with exit $rc; refusing to start next run" "$rc"
  fi
done

log "all $RUNS SWE-bench held-out run(s) completed cleanly"
log "report command:"
print_report_command >&2
