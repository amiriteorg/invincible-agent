#!/usr/bin/env python3
"""Head-to-head Terminal-Bench 2.0 report: Invincible-agent vs Droid and Claude Code.

    python3 -I bench/h2h_report.py \\
      --ia JOB_A JOB_B JOB_C \\
      --droid REPEAT_1 REPEAT_2 REPEAT_3 \\
      --claude-code REPEAT_1 REPEAT_2 REPEAT_3 \\
      [--drift DRIFT_JOB --drift-baseline BASE_1 BASE_2 BASE_3] \\
      [--splits bench/splits/tb2-2.0.json] \\
      [--ledger LEDGER.jsonl ... | --state-dir STATE_DIR] \\
      [--json | --json-out OUT.json] [--md-out OUT.md]

Strictly read-only: reads Harbor job folders, ``invbench-run.json``, spend ledgers, gate logs, and
a splits JSON file; writes nothing inside any job or state folder. Uses only the standard library
and ``invbench``'s stdlib-only audit modules, so it runs isolated (``python3 -I``) without Harbor.

Clean-pass rule (identical for every harness):
- Raw pass: verifier ``reward >= 1.0`` in ``<trial>/result.json``.
- Adjusted out if ``invbench.contamination`` finds a benchmark fetch (or grader file found / answer
  returned via a benchmark web search), OR if ``invbench.block_audit`` finds an unrouted URL naming
  the benchmark that went around the filter (``got_through``).

Pre-registered claim test (decided before any h2h data):
- Primary split: ``heldout`` (from ``--splits``; no task names are hard-coded here).
- For each baseline (Droid, Claude Code): compute each task's mean clean pass rate over the 3 runs,
  then ``IA - baseline`` summed across tasks in the split, with a 95% percentile interval from a
  deterministic paired bootstrap over tasks (resampling tasks with replacement).
- "Best" is declared ONLY when all required runs are present and complete, AND against BOTH Droid
  and Claude Code on ``heldout``:
    1. the paired bootstrap 95% CI lower bound is strictly above 0, AND
    2. the mean difference is strictly above the pre-stated bar (``3.6 / 89`` scaled to the split
       size, i.e. ``len(heldout) * 3.6 / 89`` tasks / ``+4.04`` percentage points).
- The exact same paired bootstrap and scaled bar are reported on ``untouched`` as the robustness
  check.
- If any required run is missing, duplicated, or incomplete, the script refuses to conclude
  (verdict ``inconclusive``, exit code 1).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import random
import statistics
import sys
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

BENCH_DIR = Path(__file__).resolve().parent
if str(BENCH_DIR) not in sys.path:
    sys.path.insert(0, str(BENCH_DIR))

from invbench import block_audit, contamination  # noqa: E402
from invbench.summarize import fmt_duration, fmt_usd, parse_ts  # noqa: E402

SCHEMA = "invincible-bench/h2h-report@1"
DEFAULT_SPLITS = BENCH_DIR / "splits" / "tb2-2.0.json"
DEFAULT_OVERLAY = block_audit.OVERLAY
DEFAULT_TASKS_DIR = contamination.DEFAULT_TASKS_DIR

HARNESS_IA = "invincible-agent"
HARNESS_DROID = "droid"
HARNESS_CC = "claude-code"
H2H_HARNESSES = (HARNESS_IA, HARNESS_DROID, HARNESS_CC)
BASELINES = (HARNESS_DROID, HARNESS_CC)

REPORT_SPLITS = ("all", "heldout", "untouched", "dev")
ALL_SPLITS = ("all", "heldout", "untouched", "dev", "selected")

BAR_NUM_DEFAULT = 3.6
BAR_DEN_DEFAULT = 89.0
DEFAULT_EXPECTED_RUNS = 3
DEFAULT_BOOTSTRAP = 10_000
DEFAULT_SEED = 20261216
DRIFT_ERROR_SPIKE_RATE = 0.20


# --------------------------------------------------------------------------- helpers


def _load_json(path: Path) -> Any:
    with path.open(encoding="utf-8") as fh:
        return json.load(fh)


def _span_sec(block: dict[str, Any] | None) -> float | None:
    if not isinstance(block, dict):
        return None
    start = parse_ts(block.get("started_at"))
    end = parse_ts(block.get("finished_at"))
    if start is None or end is None:
        return None
    return max(0.0, (end - start).total_seconds())


def _gate_closed_sec(path: Path, start_event: str = "hold", end_event: str = "release") -> tuple[float, int]:
    if not path.is_file():
        return 0.0, 0
    opened: dict[str, datetime] = {}
    intervals: list[tuple[datetime, datetime]] = []
    holds = 0
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            continue
        at = parse_ts(rec.get("at"))
        if at is None:
            continue
        ev = rec.get("event")
        trial = str(rec.get("trial", ""))
        if ev == start_event:
            holds += 1
            opened[trial] = at
        elif ev == end_event and trial in opened:
            intervals.append((opened.pop(trial), at))
    total = 0.0
    current: tuple[datetime, datetime] | None = None
    for s, e in sorted(intervals):
        if current and s <= current[1]:
            current = (current[0], max(current[1], e))
        else:
            if current:
                total += (current[1] - current[0]).total_seconds()
            current = (s, e)
    if current:
        total += (current[1] - current[0]).total_seconds()
    return total, holds


def _percentile(sorted_vals: list[float], q: float) -> float:
    """Linear-interpolated quantile (Type 7) on a non-empty sorted list."""
    n = len(sorted_vals)
    pos = q * (n - 1)
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    if lo == hi:
        return sorted_vals[lo]
    return sorted_vals[lo] + (pos - lo) * (sorted_vals[hi] - sorted_vals[lo])


def _stable_seed(base_seed: int, *tags: str) -> int:
    payload = f"{base_seed}:" + ":".join(tags)
    h = hashlib.sha256(payload.encode("utf-8")).digest()
    return int.from_bytes(h[:8], "big")


def _flatten_paths(items: list[str] | None) -> list[Path]:
    out: list[Path] = []
    for item in items or []:
        for part in item.split(","):
            part = part.strip()
            if part:
                out.append(Path(part))
    return out


# --------------------------------------------------------------------------- splits


@dataclass(frozen=True)
class Splits:
    path: Path
    sha256: str
    about: str
    dataset: dict[str, Any]
    date: str | None
    dev: tuple[str, ...]
    selected: tuple[str, ...]
    heldout: tuple[str, ...]
    untouched: tuple[str, ...]
    all_tasks: tuple[str, ...]

    def tasks_for(self, name: str) -> tuple[str, ...]:
        mapping = {
            "all": self.all_tasks,
            "heldout": self.heldout,
            "untouched": self.untouched,
            "dev": self.dev,
            "selected": self.selected,
        }
        return mapping[name]


def _check_task_list(data: dict[str, Any], key: str) -> list[str]:
    val = data.get(key)
    if not isinstance(val, list) or not all(isinstance(x, str) and x.strip() for x in val):
        raise ValueError(f"splits file missing valid string list {key!r}")
    if len(set(val)) != len(val):
        raise ValueError(f"splits file has duplicate tasks in {key!r}")
    return sorted(val)


def load_splits(path: Path) -> Splits:
    """Load and validate ``bench/splits/tb2-2.0.json`` (no task names hard-coded)."""
    if not path.is_file():
        raise FileNotFoundError(f"splits file not found: {path}")
    raw = path.read_bytes()
    data = json.loads(raw.decode("utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"splits file must be a JSON object: {path}")

    dev = _check_task_list(data, "dev")
    heldout = _check_task_list(data, "heldout")
    selected = _check_task_list(data, "selected")
    untouched = _check_task_list(data, "untouched")

    dev_set, heldout_set = set(dev), set(heldout)
    selected_set, untouched_set = set(selected), set(untouched)

    overlap = sorted(dev_set & heldout_set)
    if overlap:
        raise ValueError(f"splits invariant violated: dev and heldout overlap on {overlap}")
    if not selected_set <= heldout_set:
        extra = sorted(selected_set - heldout_set)
        raise ValueError(f"splits invariant violated: selected not subset of heldout ({extra})")
    expected_untouched = heldout_set - selected_set
    if untouched_set != expected_untouched:
        raise ValueError(
            "splits invariant violated: untouched must equal heldout - selected "
            f"(missing={sorted(expected_untouched - untouched_set)}, "
            f"extra={sorted(untouched_set - expected_untouched)})"
        )

    all_tasks = sorted(dev_set | heldout_set)
    if not all_tasks:
        raise ValueError("splits file defines zero tasks")

    dataset = data.get("dataset") if isinstance(data.get("dataset"), dict) else {}
    return Splits(
        path=path.resolve(),
        sha256=hashlib.sha256(raw).hexdigest(),
        about=str(data.get("about") or ""),
        dataset=dict(dataset),
        date=str(data["date"]) if data.get("date") is not None else None,
        dev=tuple(dev),
        selected=tuple(selected),
        heldout=tuple(heldout),
        untouched=tuple(untouched),
        all_tasks=tuple(all_tasks),
    )


# --------------------------------------------------------------------------- ledger


class LedgerBook:
    """Per-(job_name, trial_name) spend summed across one or more JSONL spend ledgers."""

    def __init__(self) -> None:
        self._costs: dict[tuple[str, str], float] = defaultdict(float)
        self._seen: set[tuple[str, str]] = set()
        self._estimated: dict[tuple[str, str], bool] = {}
        self._loaded_files: set[Path] = set()
        self._job_files: dict[str, set[str]] = defaultdict(set)

    def add_file(self, path: Path) -> None:
        resolved = path.resolve()
        if resolved in self._loaded_files or not resolved.is_file():
            return
        self._loaded_files.add(resolved)
        for line in resolved.read_text(encoding="utf-8", errors="replace").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(entry, dict):
                continue
            job = entry.get("job")
            trial = entry.get("trial")
            if not job or not trial or "cost_usd" not in entry or entry["cost_usd"] is None:
                continue
            try:
                cost = float(entry["cost_usd"])
            except (TypeError, ValueError):
                continue
            key = (str(job), str(trial))
            self._costs[key] += cost
            self._seen.add(key)
            self._job_files[str(job)].add(str(resolved))
            if entry.get("event") == "correction":
                if entry.get("estimated") is False:
                    self._estimated[key] = False
            else:
                self._estimated[key] = bool(entry.get("estimated"))

    def add_state_dir(self, state_dir: Path) -> None:
        if state_dir.is_dir():
            for p in sorted(state_dir.glob("spend-*.jsonl")):
                self.add_file(p)

    def maybe_discover_for_job(self, job_dir: Path) -> None:
        """Auto-discover ``<root>/state/spend-<label>.jsonl`` next to ``<root>/jobs/<job>``."""
        label = job_dir.name.split("__", 1)[0]
        candidates = [
            job_dir.parent.parent / "state" / f"spend-{label}.jsonl",
            job_dir.parent / f"spend-{label}.jsonl",
        ]
        for cand in candidates:
            if cand.is_file():
                self.add_file(cand)

    def lookup(self, job_name: str, trial_name: str) -> tuple[float | None, bool]:
        key = (job_name, trial_name)
        if key not in self._seen:
            return None, False
        return self._costs[key], self._estimated.get(key, False)

    def files_for_job(self, job_name: str) -> list[str]:
        return sorted(self._job_files.get(job_name, set()))


# --------------------------------------------------------------------------- job loading


@dataclass
class TrialRecord:
    task: str
    trial: str
    finished: bool
    raw_pass: bool
    clean_pass: bool
    tainted_block_audit: bool
    tainted_contamination: bool
    discount_reasons: list[str]
    unrouted_urls: list[str]
    contamination_grade: str | None
    exception: str | None
    agent_sec: float | None
    trial_sec: float | None
    ledger_cost_usd: float | None
    ledger_estimated: bool


@dataclass
class JobRecord:
    role: str
    expected_harness: str
    job_dir: Path
    job_name: str
    exists: bool
    has_result_json: bool
    job_id: str | None
    harness: str | None
    harness_version: str | None
    agent_source_commit: str | None
    rig_commit: str | None
    dataset_commit: str | None
    model: str | None
    started_utc: str | None
    finished_utc: str | None
    wall_sec: float | None
    ci_gate_closed_sec: float
    ci_gate_holds: int
    peak_gate_closed_sec: float
    peak_gate_holds: int
    trials: dict[str, TrialRecord]
    unfinished_trials: list[str]
    duplicate_tasks: list[str]
    block_audit_rows: list[dict[str, Any]]
    ledger_files: list[str]


def _trial_dirs(job_dir: Path) -> list[Path]:
    return sorted(
        p for p in job_dir.iterdir()
        if p.is_dir() and (p / "result.json").is_file()
    )


def load_job(
    job_dir: Path,
    *,
    role: str,
    expected_harness: str,
    routed: set[str],
    tasks_dir: Path | None,
    ledger: LedgerBook,
) -> JobRecord:
    resolved = job_dir.resolve()
    job_name = resolved.name
    if not resolved.is_dir():
        return JobRecord(
            role=role,
            expected_harness=expected_harness,
            job_dir=resolved,
            job_name=job_name,
            exists=False,
            has_result_json=False,
            job_id=None,
            harness=None,
            harness_version=None,
            agent_source_commit=None,
            rig_commit=None,
            dataset_commit=None,
            model=None,
            started_utc=None,
            finished_utc=None,
            wall_sec=None,
            ci_gate_closed_sec=0.0,
            ci_gate_holds=0,
            peak_gate_closed_sec=0.0,
            peak_gate_holds=0,
            trials={},
            unfinished_trials=[],
            duplicate_tasks=[],
            block_audit_rows=[],
            ledger_files=[],
        )

    ledger.maybe_discover_for_job(resolved)

    job_res_path = resolved / "result.json"
    has_result_json = job_res_path.is_file()
    job_res: dict[str, Any] = {}
    if has_result_json:
        try:
            loaded = _load_json(job_res_path)
            if isinstance(loaded, dict):
                job_res = loaded
        except (OSError, ValueError):
            has_result_json = False

    meta_path = resolved / "invbench-run.json"
    meta: dict[str, Any] = {}
    if meta_path.is_file():
        try:
            loaded_meta = _load_json(meta_path)
            if isinstance(loaded_meta, dict):
                meta = loaded_meta
        except (OSError, ValueError):
            pass

    job_id = str(job_res["id"]) if job_res.get("id") else None
    started_dt = parse_ts(job_res.get("started_at")) or parse_ts(meta.get("started_utc"))
    finished_dt = parse_ts(job_res.get("finished_at")) or parse_ts(meta.get("finished_utc"))
    wall_sec = (
        max(0.0, (finished_dt - started_dt).total_seconds())
        if started_dt is not None and finished_dt is not None
        else None
    )

    ci_sec, ci_holds = _gate_closed_sec(resolved / "ci-gate.jsonl")
    peak_sec, peak_holds = _gate_closed_sec(resolved / "peak-gate.jsonl")

    # Same audit rules for every harness: block_audit + contamination.
    audit_rows = block_audit.audit_job(resolved, routed)
    audit_by_trial = {r["trial"]: r for r in audit_rows}
    scan = contamination.scan_job(resolved, tasks_dir if (tasks_dir and tasks_dir.is_dir()) else None)
    contam_by_trial = {t["trial"]: t for t in scan.get("detail", [])}

    trials: dict[str, TrialRecord] = {}
    unfinished: list[str] = []
    duplicate_tasks: list[str] = []
    versions: Counter[str] = Counter()

    for tdir in _trial_dirs(resolved):
        try:
            tres = _load_json(tdir / "result.json")
        except (OSError, ValueError):
            unfinished.append(tdir.name)
            continue
        if not isinstance(tres, dict):
            unfinished.append(tdir.name)
            continue
        trial_name = str(tres.get("trial_name") or tdir.name)
        task_name = str(tres.get("task_name") or trial_name.rsplit("__", 1)[0])
        finished = bool(tres.get("finished_at"))
        if not finished:
            unfinished.append(trial_name)

        agent_info = tres.get("agent_info") or {}
        if agent_info.get("version"):
            ver = str(agent_info["version"])
            if ver.lower() not in ("unknown", "none"):
                versions[ver] += 1

        rewards = (tres.get("verifier_result") or {}).get("rewards") or {}
        reward = rewards.get("reward")
        try:
            raw_pass = reward is not None and float(reward) >= 1.0
        except (TypeError, ValueError):
            raw_pass = False

        au = audit_by_trial.get(trial_name)
        ct = contam_by_trial.get(trial_name)
        tainted_ba = bool(au and au.get("got_through"))
        tainted_ct = bool(ct and ct.get("fetch"))
        clean_pass = raw_pass and not tainted_ba and not tainted_ct

        reasons: list[str] = []
        if raw_pass and tainted_ba:
            reasons.append("block_audit: unrouted benchmark URL")
        if raw_pass and tainted_ct:
            grade = ct.get("grade") or "?"
            reasons.append(f"contamination: benchmark fetch (grade {grade})")

        exc_info = tres.get("exception_info")
        exc_type = None
        if isinstance(exc_info, dict) and exc_info:
            exc_type = str(exc_info.get("exception_type") or exc_info.get("type") or "Exception")

        agent_sec = _span_sec(tres.get("agent_execution"))
        trial_sec = _span_sec(tres)
        cost_usd, est = ledger.lookup(job_name, trial_name)

        if task_name in trials:
            duplicate_tasks.append(task_name)
        trials[task_name] = TrialRecord(
            task=task_name,
            trial=trial_name,
            finished=finished,
            raw_pass=raw_pass,
            clean_pass=clean_pass,
            tainted_block_audit=tainted_ba,
            tainted_contamination=tainted_ct,
            discount_reasons=reasons,
            unrouted_urls=list(au.get("unrouted") or []) if au else [],
            contamination_grade=ct.get("grade") if ct else None,
            exception=exc_type,
            agent_sec=agent_sec,
            trial_sec=trial_sec,
            ledger_cost_usd=cost_usd,
            ledger_estimated=est,
        )

    harness_version = ", ".join(v for v, _ in versions.most_common()) or (
        str(meta["harness_version"]) if meta.get("harness_version") else None
    )
    return JobRecord(
        role=role,
        expected_harness=expected_harness,
        job_dir=resolved,
        job_name=job_name,
        exists=True,
        has_result_json=has_result_json,
        job_id=job_id,
        harness=str(meta["harness"]) if meta.get("harness") else expected_harness,
        harness_version=harness_version,
        agent_source_commit=str(meta["agent_source_commit"]) if meta.get("agent_source_commit") else None,
        rig_commit=str(meta["rig_commit"]) if meta.get("rig_commit") else None,
        dataset_commit=str(meta["dataset_commit"]) if meta.get("dataset_commit") else None,
        model=str(meta["model"]) if meta.get("model") else None,
        started_utc=started_dt.isoformat() if started_dt else None,
        finished_utc=finished_dt.isoformat() if finished_dt else None,
        wall_sec=round(wall_sec, 1) if wall_sec is not None else None,
        ci_gate_closed_sec=round(ci_sec, 1),
        ci_gate_holds=ci_holds,
        peak_gate_closed_sec=round(peak_sec, 1),
        peak_gate_holds=peak_holds,
        trials=trials,
        unfinished_trials=sorted(unfinished),
        duplicate_tasks=sorted(set(duplicate_tasks)),
        block_audit_rows=audit_rows,
        ledger_files=ledger.files_for_job(job_name),
    )


# --------------------------------------------------------------------------- completeness


def check_completeness(
    runs_by_harness: dict[str, list[JobRecord]],
    splits: Splits,
    *,
    expected_runs: int,
    drift_job: JobRecord | None,
    drift_baselines: list[JobRecord],
) -> list[str]:
    """Return refusal reasons (empty list means all required inputs are complete and valid)."""
    reasons: list[str] = []
    required_tasks = set(splits.all_tasks)
    expected_dataset_commit = splits.dataset.get("commit")

    if not splits.heldout:
        reasons.append("splits file has an empty heldout split")

    seen_dirs_global: dict[Path, str] = {}
    seen_ids_global: dict[str, str] = {}

    for harness in H2H_HARNESSES:
        jobs = runs_by_harness.get(harness, [])
        if len(jobs) != expected_runs:
            reasons.append(f"{harness}: expected {expected_runs} runs, got {len(jobs)}")
        for j in jobs:
            if not j.exists:
                reasons.append(f"{harness}: job directory does not exist: {j.job_dir}")
                continue
            if j.job_dir in seen_dirs_global:
                reasons.append(
                    f"{harness}: duplicate job directory {j.job_name} (already used by {seen_dirs_global[j.job_dir]})"
                )
            else:
                seen_dirs_global[j.job_dir] = harness
            if j.job_id is not None:
                if j.job_id in seen_ids_global:
                    reasons.append(
                        f"{harness}: duplicate job_id {j.job_id} ({j.job_name} vs {seen_ids_global[j.job_id]})"
                    )
                else:
                    seen_ids_global[j.job_id] = j.job_name
            if j.harness and j.harness != harness:
                reasons.append(
                    f"{harness}: {j.job_name} records harness {j.harness!r} in invbench-run.json"
                )
            if not j.has_result_json:
                reasons.append(f"{harness}: {j.job_name} missing valid job result.json")
            if j.unfinished_trials:
                reasons.append(
                    f"{harness}: {j.job_name} has {len(j.unfinished_trials)} unfinished trial(s)"
                )
            if j.duplicate_tasks:
                reasons.append(
                    f"{harness}: {j.job_name} has duplicate task(s): {', '.join(j.duplicate_tasks[:5])}"
                )
            missing = sorted(required_tasks - set(j.trials.keys()))
            if missing:
                sample = ", ".join(missing[:5]) + ("..." if len(missing) > 5 else "")
                reasons.append(
                    f"{harness}: {j.job_name} missing {len(missing)} of {len(required_tasks)} split task(s) ({sample})"
                )
            if expected_dataset_commit and j.dataset_commit and j.dataset_commit != expected_dataset_commit:
                reasons.append(
                    f"{harness}: {j.job_name} dataset_commit {j.dataset_commit} != splits {expected_dataset_commit}"
                )

    if drift_job is not None:
        if not drift_job.exists:
            reasons.append(f"drift: job directory does not exist: {drift_job.job_dir}")
        elif not drift_job.has_result_json:
            reasons.append(f"drift: {drift_job.job_name} missing valid job result.json")
        elif drift_job.unfinished_trials:
            reasons.append(f"drift: {drift_job.job_name} has {len(drift_job.unfinished_trials)} unfinished trial(s)")
        elif not drift_job.trials:
            reasons.append(f"drift: {drift_job.job_name} has 0 trials")

    if drift_job is not None and drift_baselines and len(drift_baselines) != expected_runs:
        reasons.append(
            f"drift-baseline: expected {expected_runs} repeat runs, got {len(drift_baselines)}"
        )

    for b in drift_baselines:
        if not b.exists:
            reasons.append(f"drift-baseline: job directory does not exist: {b.job_dir}")
        elif not b.has_result_json:
            reasons.append(f"drift-baseline: {b.job_name} missing valid job result.json")
        elif b.unfinished_trials:
            reasons.append(f"drift-baseline: {b.job_name} has {len(b.unfinished_trials)} unfinished trial(s)")
        elif drift_job is not None and drift_job.trials:
            missing_d = sorted(set(drift_job.trials.keys()) - set(b.trials.keys()))
            if missing_d:
                reasons.append(
                    f"drift-baseline: {b.job_name} missing {len(missing_d)} drift task(s)"
                )

    return reasons


# --------------------------------------------------------------------------- stats & bootstrap


def paired_bootstrap_tasks(
    diffs: list[float],
    *,
    n_boot: int,
    seed: int,
) -> tuple[float, float]:
    """95% percentile CI on ``sum(diffs)`` by resampling tasks with replacement."""
    m = len(diffs)
    if m == 0:
        return (0.0, 0.0)
    if all(d == 0.0 for d in diffs):
        return (0.0, 0.0)
    rng = random.Random(seed)
    choices = rng.choices
    samples = [sum(choices(diffs, k=m)) for _ in range(n_boot)]
    samples.sort()
    return (_percentile(samples, 0.025), _percentile(samples, 0.975))


def split_harness_stats(
    jobs: list[JobRecord],
    tasks: tuple[str, ...],
    *,
    include_job_wall: bool = False,
) -> dict[str, Any]:
    """Per-harness metrics on a given task split across runs."""
    n_tasks = len(tasks)
    valid_jobs = [j for j in jobs if j.exists]
    clean_per_run: list[int] = []
    raw_per_run: list[int] = []
    discounted_per_run: list[int] = []
    errors_per_run: list[int] = []
    errors_by_type: Counter[str] = Counter()
    ledger_per_run: list[float | None] = []
    ledger_found_total = 0
    ledger_expected_total = 0
    ledger_estimated_total = 0
    agent_secs: list[float] = []
    trial_secs: list[float] = []
    job_walls: list[float] = []

    for j in valid_jobs:
        clean_c = 0
        raw_c = 0
        err_c = 0
        run_cost = 0.0
        run_found = 0
        for t in tasks:
            tr = j.trials.get(t)
            if tr is None:
                continue
            ledger_expected_total += 1
            if tr.raw_pass:
                raw_c += 1
            if tr.clean_pass:
                clean_c += 1
            if tr.exception:
                err_c += 1
                errors_by_type[tr.exception] += 1
            if tr.agent_sec is not None:
                agent_secs.append(tr.agent_sec)
            if tr.trial_sec is not None:
                trial_secs.append(tr.trial_sec)
            if tr.ledger_cost_usd is not None:
                run_cost += tr.ledger_cost_usd
                run_found += 1
                ledger_found_total += 1
                if tr.ledger_estimated:
                    ledger_estimated_total += 1
        clean_per_run.append(clean_c)
        raw_per_run.append(raw_c)
        discounted_per_run.append(raw_c - clean_c)
        errors_per_run.append(err_c)
        ledger_per_run.append(round(run_cost, 4) if run_found > 0 else None)
        if j.wall_sec is not None:
            job_walls.append(j.wall_sec)

    n_runs = len(valid_jobs)
    mean_clean = statistics.fmean(clean_per_run) if clean_per_run else None
    mean_raw = statistics.fmean(raw_per_run) if raw_per_run else None
    sample_sd = statistics.stdev(clean_per_run) if len(clean_per_run) >= 2 else None
    spread_min = min(clean_per_run) if clean_per_run else None
    spread_max = max(clean_per_run) if clean_per_run else None

    # Bernoulli run-to-run SD across tasks (matches invbench.repeats)
    bern_var = 0.0
    if n_runs >= 2:
        for t in tasks:
            vals = [1 if j.trials[t].clean_pass else 0 for j in valid_jobs if t in j.trials]
            if len(vals) >= 2:
                p = sum(vals) / len(vals)
                bern_var += p * (1.0 - p) * len(vals) / (len(vals) - 1)
    bernoulli_sd = math.sqrt(bern_var) if n_runs >= 2 else None

    known_run_costs = [c for c in ledger_per_run if c is not None]
    ledger_complete = ledger_expected_total > 0 and ledger_found_total == ledger_expected_total
    ledger_total = round(sum(known_run_costs), 4) if known_run_costs else None
    ledger_mean = (
        round(statistics.fmean(known_run_costs), 4)
        if len(known_run_costs) == n_runs and n_runs > 0
        else None
    )
    total_clean_passes = sum(clean_per_run)
    cost_per_clean_pass = (
        round(ledger_total / total_clean_passes, 4)
        if ledger_complete and ledger_total is not None and total_clean_passes > 0
        else None
    )

    out: dict[str, Any] = {
        "tasks": n_tasks,
        "runs": n_runs,
        "job_ids": [j.job_id for j in valid_jobs],
        "job_names": [j.job_name for j in valid_jobs],
        "clean_passes_per_run": clean_per_run,
        "raw_passes_per_run": raw_per_run,
        "discounted_per_run": discounted_per_run,
        "mean_clean_passes": round(mean_clean, 4) if mean_clean is not None else None,
        "mean_clean_rate": round(mean_clean / n_tasks, 6) if (mean_clean is not None and n_tasks) else None,
        "mean_raw_passes": round(mean_raw, 4) if mean_raw is not None else None,
        "spread_sd": round(sample_sd, 4) if sample_sd is not None else None,
        "spread_min": spread_min,
        "spread_max": spread_max,
        "spread_range": (spread_max - spread_min) if (spread_min is not None and spread_max is not None) else None,
        "bernoulli_run_sd": round(bernoulli_sd, 4) if bernoulli_sd is not None else None,
        "errors_per_run": errors_per_run,
        "errors_total": sum(errors_per_run),
        "errors_by_type": dict(sorted(errors_by_type.items())),
        "ledger_cost_per_run_usd": ledger_per_run,
        "ledger_cost_total_usd": ledger_total,
        "ledger_cost_mean_usd": ledger_mean,
        "ledger_trials_found": ledger_found_total,
        "ledger_trials_expected": ledger_expected_total,
        "ledger_complete": ledger_complete,
        "ledger_estimated_trials": ledger_estimated_total,
        "cost_per_clean_pass_usd": cost_per_clean_pass,
        "median_trial_agent_sec": round(statistics.median(agent_secs), 1) if agent_secs else None,
        "median_trial_wall_sec": round(statistics.median(trial_secs), 1) if trial_secs else None,
    }
    if include_job_wall:
        out["median_job_wall_sec"] = round(statistics.median(job_walls), 1) if job_walls else None
    return out


def claim_comparison(
    ia_jobs: list[JobRecord],
    base_jobs: list[JobRecord],
    *,
    split_name: str,
    baseline_name: str,
    tasks: tuple[str, ...],
    bar_num: float,
    bar_den: float,
    n_boot: int,
    seed: int,
) -> dict[str, Any]:
    """Paired bootstrap comparison: IA mean minus baseline mean on ``tasks``."""
    m = len(tasks)
    bar_rate = bar_num / bar_den
    bar_tasks = bar_rate * m

    ia_rates: list[float] = []
    base_rates: list[float] = []
    diffs: list[float] = []
    ia_higher = 0
    base_higher = 0
    tied = 0

    for t in tasks:
        ia_vals = [1.0 if j.trials[t].clean_pass else 0.0 for j in ia_jobs if t in j.trials]
        base_vals = [1.0 if j.trials[t].clean_pass else 0.0 for j in base_jobs if t in j.trials]
        p_ia = statistics.fmean(ia_vals) if ia_vals else 0.0
        p_base = statistics.fmean(base_vals) if base_vals else 0.0
        d = p_ia - p_base
        ia_rates.append(p_ia)
        base_rates.append(p_base)
        diffs.append(d)
        if d > 1e-12:
            ia_higher += 1
        elif d < -1e-12:
            base_higher += 1
        else:
            tied += 1

    ia_mean_tasks = sum(ia_rates)
    base_mean_tasks = sum(base_rates)
    diff_tasks = sum(diffs)
    diff_rate = (diff_tasks / m) if m else 0.0

    comp_seed = _stable_seed(seed, "claim", split_name, baseline_name)
    ci_lo, ci_hi = paired_bootstrap_tasks(diffs, n_boot=n_boot, seed=comp_seed)
    ci_lo_rate = (ci_lo / m) if m else 0.0
    ci_hi_rate = (ci_hi / m) if m else 0.0

    ci_lower_above_zero = ci_lo > 0.0
    beats_bar = diff_tasks > bar_tasks
    passes = (m > 0) and ci_lower_above_zero and beats_bar

    return {
        "split": split_name,
        "baseline": baseline_name,
        "tasks": m,
        "ia_job_ids": [j.job_id for j in ia_jobs],
        "ia_job_names": [j.job_name for j in ia_jobs],
        "baseline_job_ids": [j.job_id for j in base_jobs],
        "baseline_job_names": [j.job_name for j in base_jobs],
        "ia_mean_tasks": round(ia_mean_tasks, 4),
        "ia_mean_rate": round(ia_mean_tasks / m, 6) if m else None,
        "baseline_mean_tasks": round(base_mean_tasks, 4),
        "baseline_mean_rate": round(base_mean_tasks / m, 6) if m else None,
        "diff_tasks": round(diff_tasks, 4),
        "diff_rate": round(diff_rate, 6),
        "ci95_tasks": [round(ci_lo, 4), round(ci_hi, 4)],
        "ci95_rate": [round(ci_lo_rate, 6), round(ci_hi_rate, 6)],
        "bar_tasks": round(bar_tasks, 4),
        "bar_rate": round(bar_rate, 6),
        "bar_formula": f"{bar_num}/{bar_den:g} * {m}",
        "ci_lower_above_zero": ci_lower_above_zero,
        "beats_bar": beats_bar,
        "passes": passes,
        "paired_task_counts": {
            "ia_higher": ia_higher,
            "baseline_higher": base_higher,
            "tied": tied,
        },
        "bootstrap_replicates": n_boot,
        "bootstrap_seed": comp_seed,
    }


def analyse_drift(
    drift_job: JobRecord | None,
    drift_baselines: list[JobRecord],
    splits: Splits,
    *,
    n_boot: int,
    seed: int,
) -> dict[str, Any]:
    """Compare old IA (e.g. 8bc2071) in the h2h window against its repeats on the drift tasks."""
    if drift_job is None:
        return {"status": "not_provided", "world_moved": None, "reasons": []}
    if not drift_job.exists or not drift_job.trials:
        return {
            "status": "incomplete",
            "world_moved": None,
            "drift_job_id": drift_job.job_id,
            "drift_job_name": drift_job.job_name,
            "reasons": ["drift job missing or has no trials"],
        }

    drift_tasks = tuple(sorted(drift_job.trials.keys()))
    n_tasks = len(drift_tasks)
    outside_heldout = sorted(set(drift_tasks) - set(splits.heldout))

    drift_clean = sum(1 for t in drift_tasks if drift_job.trials[t].clean_pass)
    drift_raw = sum(1 for t in drift_tasks if drift_job.trials[t].raw_pass)
    drift_errors = sum(1 for t in drift_tasks if drift_job.trials[t].exception)
    drift_agent_secs = [
        drift_job.trials[t].agent_sec
        for t in drift_tasks
        if drift_job.trials[t].agent_sec is not None
    ]
    drift_med_sec = round(statistics.median(drift_agent_secs), 1) if drift_agent_secs else None

    valid_bases = [b for b in drift_baselines if b.exists and set(drift_tasks) <= set(b.trials.keys())]
    if not valid_bases:
        return {
            "status": "baseline_missing",
            "world_moved": None,
            "drift_job_id": drift_job.job_id,
            "drift_job_name": drift_job.job_name,
            "drift_commit": drift_job.agent_source_commit,
            "drift_version": drift_job.harness_version,
            "tasks": n_tasks,
            "drift_tasks": list(drift_tasks),
            "tasks_outside_heldout": outside_heldout,
            "drift_clean_passes": drift_clean,
            "drift_raw_passes": drift_raw,
            "drift_clean_rate": round(drift_clean / n_tasks, 6),
            "drift_errors": drift_errors,
            "drift_median_agent_sec": drift_med_sec,
            "reasons": ["no complete drift baseline repeats supplied for comparison"],
        }

    base_clean_per_run = [
        sum(1 for t in drift_tasks if b.trials[t].clean_pass) for b in valid_bases
    ]
    base_errors_per_run = [
        sum(1 for t in drift_tasks if b.trials[t].exception) for b in valid_bases
    ]
    base_agent_secs = [
        b.trials[t].agent_sec
        for b in valid_bases
        for t in drift_tasks
        if b.trials[t].agent_sec is not None
    ]
    base_med_sec = round(statistics.median(base_agent_secs), 1) if base_agent_secs else None

    base_mean = statistics.fmean(base_clean_per_run)
    base_err_mean = statistics.fmean(base_errors_per_run)

    deltas: list[float] = []
    regressed_all_pass: list[str] = []
    improved_all_fail: list[str] = []
    for t in drift_tasks:
        d_val = 1.0 if drift_job.trials[t].clean_pass else 0.0
        b_vals = [1.0 if b.trials[t].clean_pass else 0.0 for b in valid_bases]
        b_rate = statistics.fmean(b_vals)
        deltas.append(d_val - b_rate)
        if all(v == 1.0 for v in b_vals) and d_val == 0.0:
            regressed_all_pass.append(t)
        elif all(v == 0.0 for v in b_vals) and d_val == 1.0:
            improved_all_fail.append(t)

    diff_tasks = sum(deltas)
    diff_rate = diff_tasks / n_tasks
    drift_seed = _stable_seed(seed, "drift")
    ci_lo, ci_hi = paired_bootstrap_tasks(deltas, n_boot=n_boot, seed=drift_seed)

    reasons: list[str] = []
    if ci_hi < 0.0 or ci_lo > 0.0:
        direction = "dropped" if diff_tasks < 0 else "rose"
        reasons.append(
            f"8bc2071 pass rate {direction} by {diff_tasks:+.2f}/{n_tasks} tasks "
            f"({diff_rate * 100:+.1f} pp, paired bootstrap 95% CI [{ci_lo:+.2f}, {ci_hi:+.2f}] excludes 0)"
        )

    base_ds_commits = sorted({b.dataset_commit for b in valid_bases if b.dataset_commit})
    if drift_job.dataset_commit and base_ds_commits and any(c != drift_job.dataset_commit for c in base_ds_commits):
        reasons.append(
            f"dataset commit changed (repeats={base_ds_commits}, drift={drift_job.dataset_commit})"
        )

    if (drift_errors - base_err_mean) / n_tasks >= DRIFT_ERROR_SPIKE_RATE:
        reasons.append(
            f"error count jumped from {base_err_mean:.1f} (repeats mean) to {drift_errors} "
            f"on {n_tasks} tasks"
        )

    base_commits = sorted({b.agent_source_commit for b in valid_bases if b.agent_source_commit})
    commit_mismatch = bool(
        drift_job.agent_source_commit
        and base_commits
        and any(c != drift_job.agent_source_commit for c in base_commits)
    )

    world_moved = bool(reasons)
    return {
        "status": "checked",
        "world_moved": world_moved,
        "reasons": reasons,
        "commit_mismatch": commit_mismatch,
        "drift_job_id": drift_job.job_id,
        "drift_job_name": drift_job.job_name,
        "drift_commit": drift_job.agent_source_commit,
        "drift_version": drift_job.harness_version,
        "baseline_job_ids": [b.job_id for b in valid_bases],
        "baseline_job_names": [b.job_name for b in valid_bases],
        "baseline_commits": base_commits,
        "tasks": n_tasks,
        "drift_tasks": list(drift_tasks),
        "tasks_outside_heldout": outside_heldout,
        "drift_clean_passes": drift_clean,
        "drift_raw_passes": drift_raw,
        "drift_clean_rate": round(drift_clean / n_tasks, 6),
        "baseline_clean_passes_per_run": base_clean_per_run,
        "baseline_mean_passes": round(base_mean, 4),
        "baseline_mean_rate": round(base_mean / n_tasks, 6),
        "diff_tasks": round(diff_tasks, 4),
        "diff_rate": round(diff_rate, 6),
        "ci95_tasks": [round(ci_lo, 4), round(ci_hi, 4)],
        "ci95_rate": [round(ci_lo / n_tasks, 6), round(ci_hi / n_tasks, 6)],
        "regressed_from_all_pass": regressed_all_pass,
        "improved_from_all_fail": improved_all_fail,
        "drift_errors": drift_errors,
        "baseline_errors_per_run": base_errors_per_run,
        "baseline_mean_errors": round(base_err_mean, 4),
        "drift_median_agent_sec": drift_med_sec,
        "baseline_median_agent_sec": base_med_sec,
        "bootstrap_replicates": n_boot,
        "bootstrap_seed": drift_seed,
    }


# --------------------------------------------------------------------------- report assembly


def _job_manifest_entry(j: JobRecord) -> dict[str, Any]:
    discounted = [
        {
            "task": tr.task,
            "trial": tr.trial,
            "reasons": tr.discount_reasons,
            "unrouted_urls": tr.unrouted_urls,
            "contamination_grade": tr.contamination_grade,
        }
        for tr in sorted(j.trials.values(), key=lambda x: x.task)
        if tr.raw_pass and not tr.clean_pass
    ]
    costs = [tr.ledger_cost_usd for tr in j.trials.values() if tr.ledger_cost_usd is not None]
    errors_by_type = Counter(tr.exception for tr in j.trials.values() if tr.exception)
    return {
        "role": j.role,
        "harness": j.harness,
        "job_name": j.job_name,
        "job_id": j.job_id,
        "job_dir": str(j.job_dir),
        "exists": j.exists,
        "has_result_json": j.has_result_json,
        "harness_version": j.harness_version,
        "agent_source_commit": j.agent_source_commit,
        "rig_commit": j.rig_commit,
        "dataset_commit": j.dataset_commit,
        "model": j.model,
        "started_utc": j.started_utc,
        "finished_utc": j.finished_utc,
        "wall_sec": j.wall_sec,
        "ci_gate_closed_sec": j.ci_gate_closed_sec,
        "ci_gate_holds": j.ci_gate_holds,
        "peak_gate_closed_sec": j.peak_gate_closed_sec,
        "peak_gate_holds": j.peak_gate_holds,
        "trials_count": len(j.trials),
        "unfinished_trials": j.unfinished_trials,
        "raw_passes": sum(1 for tr in j.trials.values() if tr.raw_pass),
        "clean_passes": sum(1 for tr in j.trials.values() if tr.clean_pass),
        "discounted_trials": discounted,
        "errors_total": sum(errors_by_type.values()),
        "errors_by_type": dict(sorted(errors_by_type.items())),
        "block_audit_flagged": [
            {
                "trial": r["trial"],
                "task": r["task"],
                "passed": r["passed"],
                "routed": r["routed"],
                "unrouted": r["unrouted"],
                "got_through": r["got_through"],
            }
            for r in j.block_audit_rows
        ],
        "ledger_cost_usd": round(sum(costs), 4) if costs else None,
        "ledger_trials_found": len(costs),
        "ledger_estimated_trials": sum(1 for tr in j.trials.values() if tr.ledger_estimated),
        "ledger_files": j.ledger_files,
    }


def build_report(
    *,
    ia_dirs: list[Path],
    droid_dirs: list[Path],
    cc_dirs: list[Path],
    splits: Splits,
    drift_dir: Path | None = None,
    drift_baseline_dirs: list[Path] | None = None,
    ledger_files: list[Path] | None = None,
    state_dir: Path | None = None,
    overlay: Path = DEFAULT_OVERLAY,
    tasks_dir: Path | None = DEFAULT_TASKS_DIR,
    expected_runs: int = DEFAULT_EXPECTED_RUNS,
    bar_num: float = BAR_NUM_DEFAULT,
    bar_den: float = BAR_DEN_DEFAULT,
    n_boot: int = DEFAULT_BOOTSTRAP,
    seed: int = DEFAULT_SEED,
) -> dict[str, Any]:
    routed = block_audit.routed_hosts(overlay)
    ledger = LedgerBook()
    if state_dir is not None:
        ledger.add_state_dir(state_dir)
    for lf in ledger_files or []:
        ledger.add_file(lf)

    runs_by_harness: dict[str, list[JobRecord]] = {
        HARNESS_IA: [
            load_job(d, role="ia_h2h", expected_harness=HARNESS_IA, routed=routed, tasks_dir=tasks_dir, ledger=ledger)
            for d in ia_dirs
        ],
        HARNESS_DROID: [
            load_job(d, role="droid_repeat", expected_harness=HARNESS_DROID, routed=routed, tasks_dir=tasks_dir, ledger=ledger)
            for d in droid_dirs
        ],
        HARNESS_CC: [
            load_job(d, role="claude_code_repeat", expected_harness=HARNESS_CC, routed=routed, tasks_dir=tasks_dir, ledger=ledger)
            for d in cc_dirs
        ],
    }

    drift_job = (
        load_job(drift_dir, role="drift", expected_harness=HARNESS_IA, routed=routed, tasks_dir=tasks_dir, ledger=ledger)
        if drift_dir is not None
        else None
    )
    drift_baselines = [
        load_job(d, role="drift_baseline", expected_harness=HARNESS_IA, routed=routed, tasks_dir=tasks_dir, ledger=ledger)
        for d in (drift_baseline_dirs or [])
    ]

    refusal_reasons = check_completeness(
        runs_by_harness,
        splits,
        expected_runs=expected_runs,
        drift_job=drift_job,
        drift_baselines=drift_baselines,
    )
    concluded = len(refusal_reasons) == 0

    per_split: dict[str, dict[str, Any]] = {}
    for sname in ALL_SPLITS:
        tasks = splits.tasks_for(sname)
        per_split[sname] = {
            h: split_harness_stats(
                runs_by_harness[h],
                tasks,
                include_job_wall=(sname == "all"),
            )
            for h in H2H_HARNESSES
        }

    claim_tests: dict[str, dict[str, Any]] = {}
    if concluded:
        for sname in ("heldout", "untouched"):
            tasks = splits.tasks_for(sname)
            claim_tests[sname] = {
                base: claim_comparison(
                    runs_by_harness[HARNESS_IA],
                    runs_by_harness[base],
                    split_name=sname,
                    baseline_name=base,
                    tasks=tasks,
                    bar_num=bar_num,
                    bar_den=bar_den,
                    n_boot=n_boot,
                    seed=seed,
                )
                for base in BASELINES
            }
        heldout_droid = claim_tests["heldout"][HARNESS_DROID]["passes"]
        heldout_cc = claim_tests["heldout"][HARNESS_CC]["passes"]
        best = bool(heldout_droid and heldout_cc)
        verdict = "best" if best else "not_best"
        untouched_passes = (
            bool(
                claim_tests["untouched"][HARNESS_DROID]["passes"]
                and claim_tests["untouched"][HARNESS_CC]["passes"]
            )
            if splits.untouched
            else None
        )
    else:
        best = False
        verdict = "inconclusive"
        untouched_passes = None

    drift = analyse_drift(drift_job, drift_baselines, splits, n_boot=n_boot, seed=seed)

    all_jobs: list[JobRecord] = [
        *runs_by_harness[HARNESS_IA],
        *runs_by_harness[HARNESS_DROID],
        *runs_by_harness[HARNESS_CC],
        *([drift_job] if drift_job is not None else []),
        *drift_baselines,
    ]
    manifest = [_job_manifest_entry(j) for j in all_jobs]
    adjustments = [
        {
            "role": m["role"],
            "harness": m["harness"],
            "job_name": m["job_name"],
            "job_id": m["job_id"],
            **d,
        }
        for m in manifest
        for d in m["discounted_trials"]
    ]

    return {
        "schema": SCHEMA,
        "generated_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "concluded": concluded,
        "verdict": verdict,
        "best": best,
        "robustness_untouched_passes": untouched_passes,
        "refusal_reasons": refusal_reasons,
        "config": {
            "expected_runs": expected_runs,
            "bar_num": bar_num,
            "bar_den": bar_den,
            "bar_rate": round(bar_num / bar_den, 6),
            "bootstrap_replicates": n_boot,
            "bootstrap_seed": seed,
            "overlay": str(overlay.resolve()),
        },
        "splits": {
            "path": str(splits.path),
            "sha256": splits.sha256,
            "date": splits.date,
            "dataset": splits.dataset,
            "counts": {name: len(splits.tasks_for(name)) for name in ALL_SPLITS},
        },
        "claim_tests": claim_tests,
        "per_split": per_split,
        "drift": drift,
        "adjustments": adjustments,
        "jobs": manifest,
    }


# --------------------------------------------------------------------------- markdown rendering


def _fmt_ids(ids: list[str | None], names: list[str]) -> str:
    parts = [jid if jid else f"{name}(no-id)" for jid, name in zip(ids, names)]
    return ", ".join(f"`{p}`" for p in parts) if parts else "-"


def _fmt_rate_pct(rate: float | None) -> str:
    return "n/a" if rate is None else f"{rate * 100:.1f}%"


def _fmt_pp(rate: float) -> str:
    return f"{rate * 100:+.1f} pp"


def render_markdown(report: dict[str, Any]) -> str:
    lines: list[str] = []
    verdict = report["verdict"]
    lines.append("# Head-to-Head Report: Invincible-agent vs Droid and Claude Code")
    lines.append("")

    if not report["concluded"]:
        lines.append("**Verdict: INCONCLUSIVE (refused to conclude)**")
        lines.append("")
        lines.append("Refusal reasons:")
        for r in report["refusal_reasons"]:
            lines.append(f"- {r}")
    elif verdict == "best":
        lines.append("**Verdict: BEST**")
        lines.append("")
        lines.append(
            "Invincible-agent beats both Droid and Claude Code on `heldout` "
            "(paired bootstrap 95% CI lower bound > 0 and mean difference > "
            f"{report['config']['bar_num']}/{report['config']['bar_den']:g} scaled to heldout size)."
        )
        rob = report["robustness_untouched_passes"]
        if rob is True:
            lines.append("Robustness check on `untouched`: **passes** against both baselines.")
        elif rob is False:
            lines.append("Robustness check on `untouched`: **does not clear both bars** (see table below).")
    else:
        lines.append("**Verdict: NOT BEST**")
        lines.append("")
        held = report["claim_tests"].get("heldout", {})
        for base in BASELINES:
            c = held.get(base)
            if not c:
                continue
            status = "passes" if c["passes"] else "fails"
            lo, hi = c["ci95_tasks"]
            lines.append(
                f"- vs `{base}` on `heldout`: **{status}** "
                f"(diff {c['diff_tasks']:+.2f} tasks [{_fmt_pp(c['diff_rate'])}], "
                f"95% CI [{lo:+.2f}, {hi:+.2f}], bar > {c['bar_tasks']:.2f} tasks)."
            )

    lines.append("")
    sp = report["splits"]
    counts = sp["counts"]
    lines.append(
        f"Splits: `{sp['path']}` (sha256 `{sp['sha256'][:12]}`, "
        f"all={counts['all']}, heldout={counts['heldout']}, untouched={counts['untouched']}, "
        f"dev={counts['dev']}, selected={counts['selected']})."
    )
    lines.append("")

    # Claim test table
    if report["claim_tests"]:
        lines.append("## Claim Test (Paired Bootstrap Over Tasks)")
        lines.append("")
        lines.append(
            "| Split | Comparison | IA mean | Baseline mean | Diff (tasks / pp) | "
            "95% CI (tasks) | Pre-stated bar | CI low > 0 & > bar | Job IDs (IA / baseline) |"
        )
        lines.append("|---|---|---:|---:|---:|---:|---:|---|---|")
        for sname in ("heldout", "untouched"):
            if sname not in report["claim_tests"]:
                continue
            for base in BASELINES:
                c = report["claim_tests"][sname][base]
                m = c["tasks"]
                lo, hi = c["ci95_tasks"]
                label = f"`{sname}` ({m})" + (" [robustness]" if sname == "untouched" else "")
                ia_str = f"{c['ia_mean_tasks']:.2f}/{m} ({_fmt_rate_pct(c['ia_mean_rate'])})" if m else "n/a"
                b_str = f"{c['baseline_mean_tasks']:.2f}/{m} ({_fmt_rate_pct(c['baseline_mean_rate'])})" if m else "n/a"
                diff_str = f"{c['diff_tasks']:+.2f} ({_fmt_pp(c['diff_rate'])})"
                ci_str = f"[{lo:+.2f}, {hi:+.2f}]"
                bar_str = f"> {c['bar_tasks']:.2f} ({_fmt_pp(c['bar_rate'])})"
                pass_str = "**yes**" if c["passes"] else "no"
                jids = f"{_fmt_ids(c['ia_job_ids'], c['ia_job_names'])} / {_fmt_ids(c['baseline_job_ids'], c['baseline_job_names'])}"
                lines.append(
                    f"| {label} | IA - `{base}` | {ia_str} | {b_str} | {diff_str} | "
                    f"{ci_str} | {bar_str} | {pass_str} | {jids} |"
                )
        lines.append("")

    # Per-harness, per-split summary table
    lines.append("## Per-Harness and Per-Split Summary (Clean Passes)")
    lines.append("")
    lines.append(
        "| Split (N) | Harness | Clean passes / run | Mean (SD; range) | Errors (per run; total) | "
        "Ledger cost (total; /run) | Cost / clean pass | Median wall time | Job IDs |"
    )
    lines.append("|---|---|---|---:|---|---:|---:|---:|---|")
    for sname in REPORT_SPLITS:
        n_tasks = counts[sname]
        for h in H2H_HARNESSES:
            st = report["per_split"][sname][h]
            runs_str = ", ".join(str(x) for x in st["clean_passes_per_run"]) or "-"
            if st["mean_clean_passes"] is not None:
                sd_s = f"{st['spread_sd']:.2f}" if st["spread_sd"] is not None else "n/a"
                rng_s = f"{st['spread_min']}-{st['spread_max']}" if st["spread_min"] is not None else "n/a"
                mean_str = f"{st['mean_clean_passes']:.2f}/{n_tasks} ({_fmt_rate_pct(st['mean_clean_rate'])}; SD {sd_s}; {rng_s})"
            else:
                mean_str = "n/a"
            err_runs = ", ".join(str(x) for x in st["errors_per_run"]) or "-"
            err_str = f"{err_runs} (total {st['errors_total']})"
            if st["ledger_cost_total_usd"] is not None:
                cov = ""
                if st["ledger_trials_found"] < st["ledger_trials_expected"]:
                    cov = f" [{st['ledger_trials_found']}/{st['ledger_trials_expected']} trials]"
                est_note = f", {st['ledger_estimated_trials']} est" if st["ledger_estimated_trials"] else ""
                per_run = f"{fmt_usd(st['ledger_cost_mean_usd'])}/run" if st["ledger_cost_mean_usd"] is not None else "partial"
                cost_str = f"{fmt_usd(st['ledger_cost_total_usd'])} ({per_run}{est_note}){cov}"
            else:
                cost_str = "n/a"
            cpp_str = fmt_usd(st["cost_per_clean_pass_usd"])
            trial_med = fmt_duration(st["median_trial_agent_sec"] if st["median_trial_agent_sec"] is not None else st["median_trial_wall_sec"])
            if sname == "all" and st.get("median_job_wall_sec") is not None:
                wall_str = f"{trial_med} trial / {fmt_duration(st['median_job_wall_sec'])} job"
            else:
                wall_str = f"{trial_med} trial"
            jids = _fmt_ids(st["job_ids"], st["job_names"])
            lines.append(
                f"| `{sname}` ({n_tasks}) | `{h}` | {runs_str} | {mean_str} | {err_str} | "
                f"{cost_str} | {cpp_str} | {wall_str} | {jids} |"
            )
    lines.append("")

    # Drift check
    drift = report["drift"]
    lines.append("## Drift Check (Old IA in H2H Window vs Repeats)")
    lines.append("")
    if drift["status"] == "not_provided":
        lines.append("No drift job provided.")
    elif drift["status"] != "checked":
        lines.append(f"Drift check status: **{drift['status']}** ({'; '.join(drift.get('reasons') or [])}).")
    else:
        status_label = "**WORLD MOVED**" if drift["world_moved"] else "**No evidence the world moved**"
        lo, hi = drift["ci95_tasks"]
        lines.append(f"- **Assessment:** {status_label}")
        for reason in drift["reasons"]:
            lines.append(f"  - {reason}")
        if drift.get("commit_mismatch"):
            lines.append(
                f"- **Warning:** drift commit `{drift['drift_commit']}` differs from baseline commits `{drift['baseline_commits']}`."
            )
        lines.append(
            f"- **Pass rate on {drift['tasks']} tasks:** "
            f"h2h window `{drift['drift_clean_passes']}/{drift['tasks']}` ({_fmt_rate_pct(drift['drift_clean_rate'])}) "
            f"vs repeats mean `{drift['baseline_mean_passes']:.2f}/{drift['tasks']}` "
            f"({_fmt_rate_pct(drift['baseline_mean_rate'])}; per run: {drift['baseline_clean_passes_per_run']})."
        )
        lines.append(
            f"- **Difference:** {drift['diff_tasks']:+.2f} tasks ({_fmt_pp(drift['diff_rate'])}), "
            f"paired bootstrap 95% CI [{lo:+.2f}, {hi:+.2f}]."
        )
        lines.append(
            f"- **Errors & timing:** drift {drift['drift_errors']} errors vs repeats mean {drift['baseline_mean_errors']:.2f}; "
            f"median agent time {fmt_duration(drift['drift_median_agent_sec'])} vs {fmt_duration(drift['baseline_median_agent_sec'])}."
        )
        lines.append(
            f"- **Traceability:** drift `{drift['drift_job_id'] or drift['drift_job_name']}` "
            f"vs baseline {_fmt_ids(drift['baseline_job_ids'], drift['baseline_job_names'])}."
        )
        if drift["regressed_from_all_pass"]:
            lines.append(f"- **Passed all repeats, failed drift:** {', '.join(drift['regressed_from_all_pass'])}")
        if drift["improved_from_all_fail"]:
            lines.append(f"- **Failed all repeats, passed drift:** {', '.join(drift['improved_from_all_fail'])}")
    lines.append("")

    # Block-audit / contamination adjustments
    lines.append("## Clean-Pass Adjustments (Block Audit & Contamination)")
    lines.append("")
    if not report["adjustments"]:
        lines.append("No raw passes were discounted across any loaded job.")
    else:
        lines.append("| Role | Harness | Job ID | Trial | Reasons |")
        lines.append("|---|---|---|---|---|")
        for adj in report["adjustments"]:
            jid = f"`{adj['job_id']}`" if adj["job_id"] else f"`{adj['job_name']}`"
            lines.append(
                f"| `{adj['role']}` | `{adj['harness']}` | {jid} | `{adj['trial']}` | {'; '.join(adj['reasons'])} |"
            )
    lines.append("")

    # Job manifest
    lines.append("## Job Traceability Manifest")
    lines.append("")
    lines.append(
        "| Role | Harness | Job Name | Job ID | Version / Commit | Raw / Clean | Errors | Ledger Cost | Job Wall |"
    )
    lines.append("|---|---|---|---|---|---:|---:|---:|---:|")
    for j in report["jobs"]:
        jid = f"`{j['job_id']}`" if j["job_id"] else "missing"
        ver = j["harness_version"] or "-"
        if j["agent_source_commit"]:
            short = j["agent_source_commit"][:12]
            if short not in ver:
                ver = f"{ver} ({short})"
        rc = f"{j['raw_passes']}/{j['trials_count']} → {j['clean_passes']}/{j['trials_count']}"
        lines.append(
            f"| `{j['role']}` | `{j['harness']}` | `{j['job_name']}` | {jid} | {ver} | "
            f"{rc} | {j['errors_total']} | {fmt_usd(j['ledger_cost_usd'])} | {fmt_duration(j['wall_sec'])} |"
        )
    lines.append("")
    return "\n".join(lines)


# --------------------------------------------------------------------------- CLI


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--ia", nargs="+", default=[], help="Invincible-agent h2h job directories (3 runs)")
    parser.add_argument("--droid", nargs="+", default=[], help="Droid repeat job directories (3 runs)")
    parser.add_argument("--claude-code", nargs="+", default=[], dest="claude_code",
                        help="Claude Code repeat job directories (3 runs)")
    parser.add_argument("--drift", type=Path, help="Old-IA drift check job directory (15 tasks)")
    parser.add_argument("--drift-baseline", nargs="+", default=[], dest="drift_baseline",
                        help="Old-IA repeat job directories for drift comparison")
    parser.add_argument("--splits", type=Path, default=DEFAULT_SPLITS,
                        help=f"Splits JSON file (default: {DEFAULT_SPLITS})")
    parser.add_argument("--ledger", nargs="+", default=[],
                        help="Spend ledger JSONL file(s); auto-discovers <root>/state/spend-<label>.jsonl too")
    parser.add_argument("--state-dir", type=Path, dest="state_dir",
                        help="Directory containing spend-*.jsonl ledger files")
    parser.add_argument("--overlay", type=Path, default=DEFAULT_OVERLAY,
                        help="Benchmark-block Compose overlay for invbench.block_audit")
    parser.add_argument("--tasks-dir", type=Path, default=DEFAULT_TASKS_DIR,
                        help="Optional Harbor task cache for invbench.contamination")
    parser.add_argument("--expected-runs", type=int, default=DEFAULT_EXPECTED_RUNS,
                        help=f"Required complete runs per harness (default: {DEFAULT_EXPECTED_RUNS})")
    parser.add_argument("--bar-num", type=float, default=BAR_NUM_DEFAULT,
                        help=f"Numerator of pre-stated bar rate (default: {BAR_NUM_DEFAULT})")
    parser.add_argument("--bar-den", type=float, default=BAR_DEN_DEFAULT,
                        help=f"Denominator of pre-stated bar rate (default: {BAR_DEN_DEFAULT:g})")
    parser.add_argument("--bootstrap", type=int, default=DEFAULT_BOOTSTRAP,
                        help=f"Paired bootstrap replicates (default: {DEFAULT_BOOTSTRAP})")
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED,
                        help=f"Deterministic RNG seed (default: {DEFAULT_SEED})")
    parser.add_argument("--json", action="store_true", help="Print JSON report to stdout instead of Markdown")
    parser.add_argument("--json-out", type=Path, help="Write JSON report to this path")
    parser.add_argument("--md-out", type=Path, help="Write Markdown report to this path")
    args = parser.parse_args(argv)

    try:
        splits = load_splits(args.splits)
    except (OSError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    report = build_report(
        ia_dirs=_flatten_paths(args.ia),
        droid_dirs=_flatten_paths(args.droid),
        cc_dirs=_flatten_paths(args.claude_code),
        splits=splits,
        drift_dir=args.drift,
        drift_baseline_dirs=_flatten_paths(args.drift_baseline),
        ledger_files=_flatten_paths(args.ledger),
        state_dir=args.state_dir,
        overlay=args.overlay,
        tasks_dir=args.tasks_dir,
        expected_runs=args.expected_runs,
        bar_num=args.bar_num,
        bar_den=args.bar_den,
        n_boot=args.bootstrap,
        seed=args.seed,
    )

    md = render_markdown(report)
    payload = json.dumps(report, indent=2) + "\n"

    if args.json_out:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(payload, encoding="utf-8")
    if args.md_out:
        args.md_out.parent.mkdir(parents=True, exist_ok=True)
        args.md_out.write_text(md, encoding="utf-8")

    if args.json:
        sys.stdout.write(payload)
    else:
        sys.stdout.write(md)

    return 0 if report["concluded"] else 1


if __name__ == "__main__":
    sys.exit(main())
