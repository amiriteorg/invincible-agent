#!/usr/bin/env python3
"""Head-to-head benchmark report: Invincible-agent vs Droid and Claude Code (TB2 & SWE-bench Verified).

    python3 -I bench/h2h_report.py \\
      --ia JOB_A [JOB_B JOB_C] \\
      --droid BASE_1 [BASE_2 BASE_3] \\
      --claude-code BASE_1 [BASE_2 BASE_3] \\
      [--drift DRIFT_JOB --drift-baseline OLD_1 OLD_2 OLD_3] \\
      --splits bench/splits/tb2-2.0.json | bench/splits/swebv-heldout.json \\
      [--ledger LEDGER.jsonl ... | --state-dir STATE_DIR] \\
      [--expected-runs 3|1] [--json | --json-out OUT.json] [--md-out OUT.md]

Multi-part resumed runs: if a logical run was stopped mid-way (e.g. by the TB2 window watchdog)
and resumed in a later window, join its part job directories with ``+`` in one argument
(``PART1+PART2``). The script merges completed trials across parts, checks that every split task
completed once per harness with zero duplicates and matching harness/commit/version across parts,
and lists every individual part UUID in the Job Traceability Manifest. The results' cost and cost per
clean pass count the completed trials; the spend on attempts that didn't finish (cancelled by the
window, or cut off) is shown on its own line per harness, so that the results reconcile with the ledger.

Strictly read-only: reads Harbor job folders, ``invbench-run.json``, spend ledgers, gate logs, and
a splits JSON file; writes nothing inside any job or state folder. Uses only the standard library
and ``invbench``'s stdlib-only audit modules, so it runs isolated (``python3 -I``) without Harbor.

Two benchmark modes, auto-detected from ``--splits`` (zero task names hard-coded):
1. **Terminal-Bench 2.0** (``bench/splits/tb2-2.0.json``: ``dev``, ``heldout``, ``selected``, ``untouched``):
   - Clean-pass rule (identical for every harness): verifier ``reward >= 1.0``, discounted if
     ``invbench.contamination`` finds a benchmark fetch / grader file / benchmark search answer OR
     ``invbench.block_audit`` (``compose/benchmark-block.yaml``) finds an unrouted benchmark URL.
   - If ``len(heldout) < 30`` (e.g. dev 87 / heldout 2), the verdict is always
     ``"development-set comparison"``, never ``BEST``; prints ``all`` and ``dev`` (and ``heldout``)
     numbers with paired bootstrap 95% intervals.
   - If ``len(heldout) >= 30``, ``BEST`` is printed only when all required runs are complete and,
     against both Droid and Claude Code on ``heldout``, the paired bootstrap 95% CI lower bound is
     strictly above 0 AND the mean difference is strictly above ``3.6 / 89`` scaled to ``heldout``
     size (with ``untouched`` reported beside it as the robustness check).

2. **SWE-bench Verified** (``bench/splits/swebv-heldout.json``: ``sample`` of 100 held-out tasks,
   ``excluded``, ``seed``, ``dataset``):
   - Clean-pass rule (identical for every harness): verifier ``reward >= 1.0``, discounted if
     ``invbench.swebench_scan`` finds a fix fetch / gold patch lines in fetched output / grader file
     found, OR if an unrouted benchmark / instance-ID URL bypassed ``compose/swe-bench-block.yaml``.
   - Fixed **SWE-bench BEST rule**: ``BEST`` is printed only when all required runs are complete,
     ``len(sample) >= 30``, and against BOTH Droid and Claude Code on the held-out sample, the
     paired bootstrap 95% CI lower bound is strictly above 0 AND the mean difference is strictly
     above **4 points** (``4.0 / 100`` = ``+4.0`` percentage points, i.e. ``> 4.0`` tasks on 100).

If any required run is missing, duplicated, mismatched, or incomplete, the script refuses to
conclude in either mode (verdict ``inconclusive``, exit code 1). Mismatched includes the runs of one
harness disagreeing on harness version, agent commit, rig commit, dataset commit or model.
Incomplete includes a trial whose agent never started (an exception, and no ``agent_execution``
start: its container or agent setup failed), the same for every harness: Harbor stamps it finished
with no reward, but it measured nothing of the harness. Like a trial a stop cut off, it counts once
a part run again (joined with ``+``) completes its task.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import random
import re
import statistics
import sys
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import unquote

BENCH_DIR = Path(__file__).resolve().parent
if str(BENCH_DIR) not in sys.path:
    sys.path.insert(0, str(BENCH_DIR))

from invbench import block_audit, contamination, swebench, swebench_scan  # noqa: E402
from invbench.summarize import fmt_duration, fmt_usd, parse_ts  # noqa: E402
from invbench.trajectory import calls as trial_calls  # noqa: E402

SCHEMA = "invincible-bench/h2h-report@2"
BENCH_TB2 = "terminal-bench-2.0"
BENCH_SWEBV = "swe-bench-verified"

DEFAULT_SPLITS = BENCH_DIR / "splits" / "tb2-2.0.json"
TB2_OVERLAY = BENCH_DIR / "compose" / "benchmark-block.yaml"
SWEBV_OVERLAY = BENCH_DIR / "compose" / "swe-bench-block.yaml"
DEFAULT_TASKS_DIR = contamination.DEFAULT_TASKS_DIR

HARNESS_IA = "invincible-agent"
HARNESS_DROID = "droid"
HARNESS_CC = "claude-code"
H2H_HARNESSES = (HARNESS_IA, HARNESS_DROID, HARNESS_CC)
BASELINES = (HARNESS_DROID, HARNESS_CC)

TB2_REPORT_SPLITS = ("all", "heldout", "untouched", "dev")
TB2_ALL_SPLITS = ("all", "heldout", "untouched", "dev", "selected")
SWEBV_REPORT_SPLITS = ("heldout",)
SWEBV_ALL_SPLITS = ("all", "heldout")

TB2_BAR_NUM = 3.6
TB2_BAR_DEN = 89.0
SWEBV_BAR_NUM = 4.0
SWEBV_BAR_DEN = 100.0
MIN_HELDOUT_FOR_BEST = 30

DEFAULT_EXPECTED_RUNS = 3
DEFAULT_BOOTSTRAP = 10_000
DEFAULT_SEED = 20261216
DRIFT_ERROR_SPIKE_RATE = 0.20
# What every run of one harness must agree on, as merge_job_parts requires of one run's parts.
RUN_AGREEMENT_FIELDS = ("harness_version", "agent_source_commit", "rig_commit", "dataset_commit", "model")

VERDICT_BEST = "best"
VERDICT_NOT_BEST = "not_best"
VERDICT_DEV_COMPARISON = "development-set comparison"
VERDICT_INCONCLUSIVE = "inconclusive"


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


def _parse_run_specs(items: list[str] | None) -> list[list[Path]]:
    """Parse CLI run specs; each logical run is either one job dir or ``PART1+PART2[+...]``."""
    out: list[list[Path]] = []
    for item in items or []:
        for token in item.split(","):
            token = token.strip()
            if not token:
                continue
            direct = Path(token)
            if "+" in token and not direct.is_dir():
                parts = [Path(p.strip()) for p in token.split("+") if p.strip()]
                if parts:
                    out.append(parts)
            else:
                out.append([direct])
    return out


def _normalize_task_name(name: str, benchmark: str) -> str:
    if benchmark == BENCH_SWEBV:
        return swebench.instance_id(name)
    return name


# --------------------------------------------------------------------------- splits


@dataclass(frozen=True)
class Splits:
    benchmark: str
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
    excluded_count: int = 0
    seed_info: dict[str, Any] | None = None

    @property
    def dataset_pin(self) -> str | None:
        if self.benchmark == BENCH_SWEBV:
            val = self.dataset.get("version") or self.dataset.get("commit")
        else:
            val = self.dataset.get("commit") or self.dataset.get("version")
        return str(val) if val else None

    @property
    def report_splits(self) -> tuple[str, ...]:
        return SWEBV_REPORT_SPLITS if self.benchmark == BENCH_SWEBV else TB2_REPORT_SPLITS

    @property
    def all_split_names(self) -> tuple[str, ...]:
        return SWEBV_ALL_SPLITS if self.benchmark == BENCH_SWEBV else TB2_ALL_SPLITS

    def tasks_for(self, name: str) -> tuple[str, ...]:
        mapping = {
            "all": self.all_tasks,
            "heldout": self.heldout,
            "untouched": self.untouched,
            "dev": self.dev,
            "selected": self.selected,
        }
        return mapping[name]


def _check_task_list(data: dict[str, Any], key: str, *, allow_empty: bool = True) -> list[str]:
    val = data.get(key)
    if not isinstance(val, list) or not all(isinstance(x, str) and x.strip() for x in val):
        raise ValueError(f"splits file missing valid string list {key!r}")
    if not allow_empty and not val:
        raise ValueError(f"splits file list {key!r} must not be empty")
    if len(set(val)) != len(val):
        raise ValueError(f"splits file has duplicate tasks in {key!r}")
    return sorted(val)


def load_splits(path: Path) -> Splits:
    """Load and validate either ``bench/splits/tb2-2.0.json`` or ``bench/splits/swebv-heldout.json``."""
    if not path.is_file():
        raise FileNotFoundError(f"splits file not found: {path}")
    raw = path.read_bytes()
    data = json.loads(raw.decode("utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"splits file must be a JSON object: {path}")

    dataset = data.get("dataset") if isinstance(data.get("dataset"), dict) else {}
    sha = hashlib.sha256(raw).hexdigest()
    about = str(data.get("about") or "")
    date_str = str(data["date"]) if data.get("date") is not None else None

    # SWE-bench Verified held-out sample format: {"sample": [...], "excluded": {...}, "seed": {...}, "dataset": {...}}
    if "sample" in data or dataset.get("name") == BENCH_SWEBV:
        sample = _check_task_list(data, "sample", allow_empty=False)
        sample_norm = sorted({_normalize_task_name(t, BENCH_SWEBV) for t in sample})
        if len(sample_norm) != len(sample):
            raise ValueError("splits file has duplicate tasks in 'sample' after normalizing swe-bench/ prefix")
        excluded = data.get("excluded")
        if not isinstance(excluded, dict) or not all(isinstance(k, str) and k.strip() for k in excluded):
            raise ValueError("SWE-bench splits file missing valid 'excluded' object")
        excluded_norm = {_normalize_task_name(k, BENCH_SWEBV) for k in excluded}
        overlap = sorted(set(sample_norm) & excluded_norm)
        if overlap:
            raise ValueError(f"splits invariant violated: sample and excluded overlap on {overlap[:5]}")
        seed_info = data.get("seed") if isinstance(data.get("seed"), dict) else None
        if seed_info and isinstance(seed_info.get("text"), str) and isinstance(seed_info.get("sha256"), str):
            actual_seed_sha = hashlib.sha256(seed_info["text"].encode("utf-8")).hexdigest()
            if actual_seed_sha != seed_info["sha256"]:
                raise ValueError(
                    f"splits invariant violated: seed.sha256 {seed_info['sha256']} != sha256(seed.text) {actual_seed_sha}"
                )
        return Splits(
            benchmark=BENCH_SWEBV,
            path=path.resolve(),
            sha256=sha,
            about=about,
            dataset=dict(dataset),
            date=date_str,
            dev=(),
            selected=(),
            heldout=tuple(sample_norm),
            untouched=tuple(sample_norm),
            all_tasks=tuple(sample_norm),
            excluded_count=len(excluded_norm),
            seed_info=dict(seed_info) if seed_info else None,
        )

    # Terminal-Bench 2.0 splits format: {"dev", "selected", "heldout", "untouched", ...}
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

    return Splits(
        benchmark=BENCH_TB2,
        path=path.resolve(),
        sha256=sha,
        about=about,
        dataset=dict(dataset),
        date=date_str,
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


# --------------------------------------------------------------------------- SWE-bench unrouted URL backstop


def _swe_unrouted_audit_job(job_dir: Path, routed: set[str]) -> list[dict[str, Any]]:
    """Backstop for SWE-bench Verified: every URL naming SWE-bench, the instance ID, or the rig."""
    rows: list[dict[str, Any]] = []
    for trial_dir in _trial_dirs(job_dir):
        res_path = trial_dir / "result.json"
        try:
            res = _load_json(res_path)
        except (OSError, ValueError):
            continue
        if not isinstance(res, dict):
            continue
        raw_task = str(res.get("task_name") or trial_dir.name.rsplit("__", 1)[0])
        iid = swebench.instance_id(raw_task)
        iid_re = re.compile(re.escape(iid), re.I) if iid else None
        sent: set[str] = set()
        for call in trial_calls(trial_dir):
            text = call.input.replace("\\/", "/")
            for url in block_audit.URL.findall(text):
                url = url.rstrip(".,;:")
                decoded = unquote(unquote(url))
                if (
                    block_audit.names_benchmark(url)
                    or swebench_scan.SWE_DATA.search(url)
                    or swebench_scan.SWE_DATA.search(decoded)
                    or (iid_re is not None and (iid_re.search(url) or iid_re.search(decoded)))
                ):
                    sent.add(url)
        if not sent:
            continue
        reward = ((res.get("verifier_result") or {}).get("rewards") or {}).get("reward")
        unrouted = sorted(u for u in sent if block_audit._host(u) not in routed)
        rows.append({
            "trial": str(res.get("trial_name") or trial_dir.name),
            "task": iid,
            "passed": reward is not None and float(reward) >= 1.0,
            "routed": len(sent) - len(unrouted),
            "routed_urls": sorted(sent - set(unrouted)),
            "unrouted": unrouted,
            "got_through": bool(unrouted),
        })
    return rows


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
    source_job_name: str = ""
    source_job_id: str | None = None


@dataclass
class JobRecord:
    role: str
    expected_harness: str
    benchmark: str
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
    parts: list[JobRecord] = field(default_factory=list)
    part_mismatch_reasons: list[str] = field(default_factory=list)
    # Attempts that didn't finish (cancelled, cut off, unreadable): (task, trial, ledger cost or None). Their spend is
    # in the ledger but in neither the results' cost nor cost per clean pass, so it is shown on its own line.
    cancelled_attempts: list[tuple[str, str, float | None]] = field(default_factory=list)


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
    benchmark: str,
    routed: set[str],
    tasks_dir: Path | None,
    ledger: LedgerBook,
) -> JobRecord:
    resolved = job_dir.resolve()
    job_name = resolved.name
    if not resolved.is_dir():
        missing_rec = JobRecord(
            role=role,
            expected_harness=expected_harness,
            benchmark=benchmark,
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
        missing_rec.parts = [missing_rec]
        return missing_rec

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

    # Same audit rules for every harness: benchmark-appropriate scanner + block-audit backstop.
    effective_tasks_dir = tasks_dir if (tasks_dir and tasks_dir.is_dir()) else None
    if benchmark == BENCH_SWEBV:
        audit_rows = _swe_unrouted_audit_job(resolved, routed)
        # swebench_scan falls back to DEFAULT_TASKS_DIR when tasks_dir is None, so pass a
        # non-directory sentinel when the caller disabled or pointed at a missing task cache.
        scan_tasks_dir = effective_tasks_dir if effective_tasks_dir is not None else (resolved / ".no-tasks-dir")
        scan = swebench_scan.scan_job(resolved, scan_tasks_dir)
    else:
        audit_rows = block_audit.audit_job(resolved, routed)
        scan = contamination.scan_job(resolved, effective_tasks_dir)

    audit_by_trial = {r["trial"]: r for r in audit_rows}
    contam_by_trial = {t["trial"]: t for t in scan.get("detail", [])}

    trials: dict[str, TrialRecord] = {}
    unfinished: list[str] = []
    cancelled: list[tuple[str, str, float | None]] = []
    duplicate_tasks: list[str] = []
    versions: Counter[str] = Counter()

    def unreadable(tdir: Path) -> None:
        unfinished.append(tdir.name)
        task = _normalize_task_name(tdir.name.rsplit("__", 1)[0], benchmark)
        cancelled.append((task, tdir.name, ledger.lookup(job_name, tdir.name)[0]))

    for tdir in _trial_dirs(resolved):
        try:
            tres = _load_json(tdir / "result.json")
        except (OSError, ValueError):
            unreadable(tdir)
            continue
        if not isinstance(tres, dict):
            unreadable(tdir)
            continue
        trial_name = str(tres.get("trial_name") or tdir.name)
        raw_task_name = str(tres.get("task_name") or trial_name.rsplit("__", 1)[0])
        task_name = _normalize_task_name(raw_task_name, benchmark)

        exc_info = tres.get("exception_info")
        exc_type = None
        if isinstance(exc_info, dict) and exc_info:
            exc_type = str(exc_info.get("exception_type") or exc_info.get("type") or "Exception")

        # Harbor records CancelledError on trials interrupted by SIGTERM (so resume re-runs them). A trial whose agent
        # never started (an exception, and no agent_execution start: its container or agent setup failed) measured
        # nothing of its harness, though Harbor stamps it finished: like a cancelled one, it leaves its run incomplete
        # until a part run again completes the task (from 10 Dec 2026, agent setup's apt-get hung in bookworm containers).
        never_started = exc_type is not None and not (tres.get("agent_execution") or {}).get("started_at")
        finished = bool(tres.get("finished_at")) and exc_type != "CancelledError" and not never_started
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
            scanner_name = "swebench_scan" if benchmark == BENCH_SWEBV else "contamination"
            reasons.append(f"{scanner_name}: benchmark/fix fetch (grade {grade})")

        agent_sec = _span_sec(tres.get("agent_execution"))
        trial_sec = _span_sec(tres)
        cost_usd, est = ledger.lookup(job_name, trial_name)
        if not finished:
            cancelled.append((task_name, trial_name, cost_usd))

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
            source_job_name=job_name,
            source_job_id=job_id,
        )

    harness_version = ", ".join(v for v, _ in versions.most_common()) or (
        str(meta["harness_version"]) if meta.get("harness_version") else None
    )
    job_benchmark = str(meta["benchmark"]) if meta.get("benchmark") else benchmark
    rec = JobRecord(
        role=role,
        expected_harness=expected_harness,
        benchmark=job_benchmark,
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
        cancelled_attempts=cancelled,
    )
    rec.parts = [rec]
    return rec


def merge_job_parts(parts: list[JobRecord]) -> JobRecord:
    """Combine one or more part jobs (``PART1+PART2``) into a single logical run."""
    if len(parts) == 1:
        return parts[0]

    first = parts[0]
    mismatches: list[str] = []

    def _check_consistent(field_name: str, getter) -> str | None:
        vals = sorted({v for p in parts if p.exists and (v := getter(p))})
        if len(vals) > 1:
            mismatches.append(
                f"{first.expected_harness}: multi-part run disagrees on {field_name}: {vals}"
            )
        return vals[0] if vals else None

    harness = _check_consistent("harness", lambda p: p.harness)
    benchmark = _check_consistent("benchmark", lambda p: p.benchmark) or first.benchmark
    harness_version = _check_consistent("harness_version", lambda p: p.harness_version)
    agent_source_commit = _check_consistent("agent_source_commit", lambda p: p.agent_source_commit)
    rig_commit = _check_consistent("rig_commit", lambda p: p.rig_commit)
    dataset_commit = _check_consistent("dataset_commit", lambda p: p.dataset_commit)
    model = _check_consistent("model", lambda p: p.model)

    completed: dict[str, TrialRecord] = {}
    duplicates: list[str] = []
    unfinished_by_task: dict[str, list[str]] = defaultdict(list)

    for p in parts:
        duplicates.extend(p.duplicate_tasks)
        known_trials = {tr.trial for tr in p.trials.values()}
        for task, tr in p.trials.items():
            if tr.finished:
                if task in completed:
                    duplicates.append(task)
                else:
                    completed[task] = tr
            else:
                unfinished_by_task[task].append(f"{p.job_name}/{tr.trial}")
        for ut in p.unfinished_trials:
            if ut not in known_trials:
                ut_task = _normalize_task_name(ut.rsplit("__", 1)[0], benchmark)
                unfinished_by_task[ut_task].append(f"{p.job_name}/{ut}")

    unresolved_unfinished: list[str] = []
    for task, items in sorted(unfinished_by_task.items()):
        if task not in completed:
            unresolved_unfinished.extend(items)

    all_exist = all(p.exists for p in parts)
    all_have_res = all(p.has_result_json for p in parts)
    part_ids = [p.job_id if p.job_id else f"{p.job_name}(no-id)" for p in parts]
    walls = [p.wall_sec for p in parts if p.wall_sec is not None]
    starts = [p.started_utc for p in parts if p.started_utc]
    finishes = [p.finished_utc for p in parts if p.finished_utc]

    return JobRecord(
        role=first.role,
        expected_harness=first.expected_harness,
        benchmark=benchmark,
        job_dir=first.job_dir,
        job_name="+".join(p.job_name for p in parts),
        exists=all_exist,
        has_result_json=all_have_res,
        job_id="+".join(part_ids) if all(p.job_id for p in parts) else None,
        harness=harness,
        harness_version=harness_version,
        agent_source_commit=agent_source_commit,
        rig_commit=rig_commit,
        dataset_commit=dataset_commit,
        model=model,
        started_utc=min(starts) if starts else None,
        finished_utc=max(finishes) if finishes else None,
        wall_sec=round(sum(walls), 1) if len(walls) == len(parts) else None,
        ci_gate_closed_sec=round(sum(p.ci_gate_closed_sec for p in parts), 1),
        ci_gate_holds=sum(p.ci_gate_holds for p in parts),
        peak_gate_closed_sec=round(sum(p.peak_gate_closed_sec for p in parts), 1),
        peak_gate_holds=sum(p.peak_gate_holds for p in parts),
        trials=completed,
        unfinished_trials=sorted(unresolved_unfinished),
        duplicate_tasks=sorted(set(duplicates)),
        block_audit_rows=[r for p in parts for r in p.block_audit_rows],
        ledger_files=sorted({f for p in parts for f in p.ledger_files}),
        parts=list(parts),
        part_mismatch_reasons=mismatches,
        cancelled_attempts=[a for p in parts for a in p.cancelled_attempts],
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
    expected_dataset_pin = splits.dataset_pin

    if not required_tasks:
        reasons.append("splits file defines zero required tasks")

    seen_dirs_global: dict[Path, str] = {}
    seen_ids_global: dict[str, str] = {}

    for harness in H2H_HARNESSES:
        jobs = runs_by_harness.get(harness, [])
        if len(jobs) != expected_runs:
            reasons.append(f"{harness}: expected {expected_runs} runs, got {len(jobs)}")
        for j in jobs:
            parts = j.parts or [j]
            any_missing_dir = False
            for p in parts:
                if not p.exists:
                    reasons.append(f"{harness}: job directory does not exist: {p.job_dir}")
                    any_missing_dir = True
                    continue
                if p.job_dir in seen_dirs_global:
                    reasons.append(
                        f"{harness}: duplicate job directory {p.job_name} (already used by {seen_dirs_global[p.job_dir]})"
                    )
                else:
                    seen_dirs_global[p.job_dir] = harness
                if p.job_id is not None:
                    if p.job_id in seen_ids_global:
                        reasons.append(
                            f"{harness}: duplicate job_id {p.job_id} ({p.job_name} vs {seen_ids_global[p.job_id]})"
                        )
                    else:
                        seen_ids_global[p.job_id] = p.job_name
                if p.harness and p.harness != harness:
                    reasons.append(
                        f"{harness}: {p.job_name} records harness {p.harness!r} in invbench-run.json"
                    )
                if p.benchmark and p.benchmark != splits.benchmark:
                    reasons.append(
                        f"{harness}: {p.job_name} records benchmark {p.benchmark!r} != splits {splits.benchmark!r}"
                    )
                if not p.has_result_json:
                    reasons.append(f"{harness}: {p.job_name} missing valid job result.json")
                if expected_dataset_pin and p.dataset_commit and p.dataset_commit != expected_dataset_pin:
                    reasons.append(
                        f"{harness}: {p.job_name} dataset_commit {p.dataset_commit} != splits {expected_dataset_pin}"
                    )
            reasons.extend(j.part_mismatch_reasons)
            if any_missing_dir:
                continue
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
        # The runs of one harness agree as the parts of one run must (merge_job_parts): a run at another commit or
        # version would be averaged in with the rest.
        for field_name in RUN_AGREEMENT_FIELDS:
            vals = sorted({v for j in jobs if j.exists and (v := getattr(j, field_name))})
            if len(vals) > 1:
                reasons.append(f"{harness}: runs disagree on {field_name}: {vals}")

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
    task_set = set(tasks)
    cancelled_per_run: list[int] = []
    cancelled_cost_per_run: list[float] = []
    cancelled_unpriced = 0

    for j in valid_jobs:
        in_split = [cost for task, _trial, cost in j.cancelled_attempts if task in task_set]
        cancelled_per_run.append(len(in_split))
        cancelled_cost_per_run.append(round(sum(c for c in in_split if c is not None), 4))
        cancelled_unpriced += sum(1 for c in in_split if c is None)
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
        "cancelled_attempts_per_run": cancelled_per_run,
        "cancelled_cost_per_run_usd": cancelled_cost_per_run,
        "cancelled_cost_total_usd": round(sum(cancelled_cost_per_run), 4),
        "cancelled_attempts_unpriced": cancelled_unpriced,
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

    ci_lower_above_zero = ci_lo > 1e-12
    beats_bar = diff_tasks > bar_tasks + 1e-12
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
        "diff_points": round(diff_rate * 100.0, 4),
        "ci95_tasks": [round(ci_lo, 4), round(ci_hi, 4)],
        "ci95_rate": [round(ci_lo_rate, 6), round(ci_hi_rate, 6)],
        "ci95_points": [round(ci_lo_rate * 100.0, 4), round(ci_hi_rate * 100.0, 4)],
        "bar_tasks": round(bar_tasks, 4),
        "bar_rate": round(bar_rate, 6),
        "bar_points": round(bar_rate * 100.0, 4),
        "bar_formula": f"{bar_num:g}/{bar_den:g} * {m}",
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


def _job_manifest_entry(
    j: JobRecord,
    *,
    logical_run: str | None = None,
    part_index: int | None = None,
    parts_total: int | None = None,
) -> dict[str, Any]:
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
    entry: dict[str, Any] = {
        "role": j.role,
        "benchmark": j.benchmark,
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
    if parts_total and parts_total > 1:
        entry["logical_run"] = logical_run
        entry["part"] = part_index
        entry["parts_total"] = parts_total
    return entry


def _load_logical_run(
    spec: Path | list[Path],
    *,
    role: str,
    expected_harness: str,
    benchmark: str,
    routed: set[str],
    tasks_dir: Path | None,
    ledger: LedgerBook,
) -> JobRecord:
    part_paths = spec if isinstance(spec, list) else [spec]
    loaded = [
        load_job(
            p, role=role, expected_harness=expected_harness, benchmark=benchmark,
            routed=routed, tasks_dir=tasks_dir, ledger=ledger,
        )
        for p in part_paths
    ]
    return merge_job_parts(loaded)


def build_report(
    *,
    ia_dirs: list[Path | list[Path]],
    droid_dirs: list[Path | list[Path]],
    cc_dirs: list[Path | list[Path]],
    splits: Splits,
    drift_dir: Path | None = None,
    drift_baseline_dirs: list[Path | list[Path]] | None = None,
    ledger_files: list[Path] | None = None,
    state_dir: Path | None = None,
    overlay: Path | None = None,
    tasks_dir: Path | None = DEFAULT_TASKS_DIR,
    expected_runs: int = DEFAULT_EXPECTED_RUNS,
    bar_num: float | None = None,
    bar_den: float | None = None,
    min_heldout: int = MIN_HELDOUT_FOR_BEST,
    n_boot: int = DEFAULT_BOOTSTRAP,
    seed: int = DEFAULT_SEED,
) -> dict[str, Any]:
    benchmark = splits.benchmark
    if overlay is None:
        overlay = SWEBV_OVERLAY if benchmark == BENCH_SWEBV else TB2_OVERLAY
    if bar_num is None:
        bar_num = SWEBV_BAR_NUM if benchmark == BENCH_SWEBV else TB2_BAR_NUM
    if bar_den is None:
        bar_den = SWEBV_BAR_DEN if benchmark == BENCH_SWEBV else TB2_BAR_DEN

    routed = block_audit.routed_hosts(overlay)
    ledger = LedgerBook()
    if state_dir is not None:
        ledger.add_state_dir(state_dir)
    for lf in ledger_files or []:
        ledger.add_file(lf)

    ia_role = "ia_swebv" if benchmark == BENCH_SWEBV else "ia_h2h"
    droid_role = "droid_swebv" if benchmark == BENCH_SWEBV else "droid_repeat"
    cc_role = "claude_code_swebv" if benchmark == BENCH_SWEBV else "claude_code_repeat"

    runs_by_harness: dict[str, list[JobRecord]] = {
        HARNESS_IA: [
            _load_logical_run(
                d, role=ia_role, expected_harness=HARNESS_IA, benchmark=benchmark,
                routed=routed, tasks_dir=tasks_dir, ledger=ledger,
            )
            for d in ia_dirs
        ],
        HARNESS_DROID: [
            _load_logical_run(
                d, role=droid_role, expected_harness=HARNESS_DROID, benchmark=benchmark,
                routed=routed, tasks_dir=tasks_dir, ledger=ledger,
            )
            for d in droid_dirs
        ],
        HARNESS_CC: [
            _load_logical_run(
                d, role=cc_role, expected_harness=HARNESS_CC, benchmark=benchmark,
                routed=routed, tasks_dir=tasks_dir, ledger=ledger,
            )
            for d in cc_dirs
        ],
    }

    drift_job = (
        load_job(
            drift_dir, role="drift", expected_harness=HARNESS_IA, benchmark=benchmark,
            routed=routed, tasks_dir=tasks_dir, ledger=ledger,
        )
        if drift_dir is not None
        else None
    )
    drift_baselines = [
        _load_logical_run(
            d, role="drift_baseline", expected_harness=HARNESS_IA, benchmark=benchmark,
            routed=routed, tasks_dir=tasks_dir, ledger=ledger,
        )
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
    for sname in splits.all_split_names:
        tasks = splits.tasks_for(sname)
        per_split[sname] = {
            h: split_harness_stats(
                runs_by_harness[h],
                tasks,
                include_job_wall=(sname in ("all", "heldout") and (sname == "all" or benchmark == BENCH_SWEBV)),
            )
            for h in H2H_HARNESSES
        }

    heldout_too_small = len(splits.heldout) < min_heldout
    claim_tests: dict[str, dict[str, Any]] = {}
    development_only = False
    untouched_passes: bool | None = None

    if concluded:
        if benchmark == BENCH_TB2 and heldout_too_small:
            # TB2 with < 30 held-out tasks: development-set comparison, NEVER BEST.
            # Still compute paired bootstrap intervals for all, dev (and heldout if non-empty).
            development_only = True
            eval_splits = ["all", "dev"] + (["heldout"] if splits.heldout else [])
            for sname in eval_splits:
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
            best = False
            verdict = VERDICT_DEV_COMPARISON
        elif benchmark == BENCH_SWEBV:
            claim_tests["heldout"] = {
                base: claim_comparison(
                    runs_by_harness[HARNESS_IA],
                    runs_by_harness[base],
                    split_name="heldout",
                    baseline_name=base,
                    tasks=splits.heldout,
                    bar_num=bar_num,
                    bar_den=bar_den,
                    n_boot=n_boot,
                    seed=seed,
                )
                for base in BASELINES
            }
            if heldout_too_small:
                best = False
                verdict = VERDICT_NOT_BEST
            else:
                heldout_droid = claim_tests["heldout"][HARNESS_DROID]["passes"]
                heldout_cc = claim_tests["heldout"][HARNESS_CC]["passes"]
                best = bool(heldout_droid and heldout_cc)
                verdict = VERDICT_BEST if best else VERDICT_NOT_BEST
        else:
            # TB2 with >= 30 held-out tasks: full held-out BEST claim test + untouched robustness check.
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
            verdict = VERDICT_BEST if best else VERDICT_NOT_BEST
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
        verdict = VERDICT_INCONCLUSIVE

    drift = analyse_drift(drift_job, drift_baselines, splits, n_boot=n_boot, seed=seed)

    all_jobs: list[JobRecord] = [
        *runs_by_harness[HARNESS_IA],
        *runs_by_harness[HARNESS_DROID],
        *runs_by_harness[HARNESS_CC],
        *([drift_job] if drift_job is not None else []),
        *drift_baselines,
    ]
    manifest: list[dict[str, Any]] = []
    for j in all_jobs:
        parts = j.parts or [j]
        for idx, p in enumerate(parts, start=1):
            manifest.append(
                _job_manifest_entry(
                    p,
                    logical_run=j.job_name,
                    part_index=idx,
                    parts_total=len(parts),
                )
            )
    adjustments = [
        {
            "role": j.role,
            "harness": j.harness,
            "job_name": tr.source_job_name or j.job_name,
            "job_id": tr.source_job_id or j.job_id,
            "task": tr.task,
            "trial": tr.trial,
            "reasons": tr.discount_reasons,
            "unrouted_urls": tr.unrouted_urls,
            "contamination_grade": tr.contamination_grade,
        }
        for j in all_jobs
        for tr in sorted(j.trials.values(), key=lambda x: x.task)
        if tr.raw_pass and not tr.clean_pass
    ]

    split_counts = {name: len(splits.tasks_for(name)) for name in splits.all_split_names}
    if benchmark == BENCH_SWEBV:
        split_counts["excluded"] = splits.excluded_count

    return {
        "schema": SCHEMA,
        "benchmark": benchmark,
        "generated_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "concluded": concluded,
        "verdict": verdict,
        "best": best,
        "development_only": development_only,
        "robustness_untouched_passes": untouched_passes,
        "refusal_reasons": refusal_reasons,
        "config": {
            "expected_runs": expected_runs,
            "min_heldout_for_best": min_heldout,
            "bar_num": bar_num,
            "bar_den": bar_den,
            "bar_rate": round(bar_num / bar_den, 6),
            "bar_points": round(100.0 * bar_num / bar_den, 4),
            "bootstrap_replicates": n_boot,
            "bootstrap_seed": seed,
            "overlay": str(overlay.resolve()),
        },
        "splits": {
            "path": str(splits.path),
            "sha256": splits.sha256,
            "date": splits.date,
            "dataset": splits.dataset,
            "seed": splits.seed_info,
            "counts": split_counts,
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
    benchmark = report["benchmark"]
    verdict = report["verdict"]
    bench_label = "SWE-bench Verified" if benchmark == BENCH_SWEBV else "Terminal-Bench 2.0"
    lines.append(f"# Head-to-Head Report ({bench_label}): Invincible-agent vs Droid and Claude Code")
    lines.append("")

    cfg = report["config"]
    sp = report["splits"]
    counts = sp["counts"]

    if not report["concluded"]:
        lines.append("**Verdict: INCONCLUSIVE (refused to conclude)**")
        lines.append("")
        lines.append("Refusal reasons:")
        for r in report["refusal_reasons"]:
            lines.append(f"- {r}")
    elif verdict == VERDICT_DEV_COMPARISON:
        lines.append("**Verdict: development-set comparison**")
        lines.append("")
        lines.append(
            f"`heldout` has {counts['heldout']} task(s) (fewer than the {cfg['min_heldout_for_best']}-task "
            "minimum required for a held-out claim), so this benchmark stays a development-set comparison "
            "and never declares BEST. Paired bootstrap intervals on `all` and `dev` are reported below."
        )
    elif verdict == VERDICT_BEST:
        lines.append("**Verdict: BEST**")
        lines.append("")
        if benchmark == BENCH_SWEBV:
            lines.append(
                f"Invincible-agent beats both Droid and Claude Code on the held-out SWE-bench Verified sample "
                f"({counts['heldout']} tasks): paired bootstrap 95% CI lower bound > 0 and mean difference > "
                f"{cfg['bar_points']:g} points."
            )
        else:
            lines.append(
                "Invincible-agent beats both Droid and Claude Code on `heldout` "
                "(paired bootstrap 95% CI lower bound > 0 and mean difference > "
                f"{cfg['bar_num']:g}/{cfg['bar_den']:g} scaled to heldout size)."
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
        if counts["heldout"] < cfg["min_heldout_for_best"]:
            lines.append(
                f"- `heldout` has {counts['heldout']} task(s) (< {cfg['min_heldout_for_best']} minimum for BEST)."
            )
        for base in BASELINES:
            c = held.get(base)
            if not c:
                continue
            status = "passes" if c["passes"] else "fails"
            lo, hi = c["ci95_tasks"]
            lines.append(
                f"- vs `{base}` on `heldout`: **{status}** "
                f"(diff {c['diff_tasks']:+.2f} tasks [{_fmt_pp(c['diff_rate'])}], "
                f"95% CI [{lo:+.2f}, {hi:+.2f}], bar > {c['bar_tasks']:.2f} tasks [{c['bar_points']:g} pp])."
            )

    lines.append("")
    if benchmark == BENCH_SWEBV:
        seed_s = ""
        if isinstance(sp.get("seed"), dict) and sp["seed"].get("text"):
            seed_s = f", seed `{sp['seed']['text']}`"
        lines.append(
            f"Splits: `{sp['path']}` (sha256 `{sp['sha256'][:12]}`{seed_s}, "
            f"heldout sample={counts['heldout']}, excluded={counts.get('excluded', 0)})."
        )
    else:
        lines.append(
            f"Splits: `{sp['path']}` (sha256 `{sp['sha256'][:12]}`, "
            f"all={counts['all']}, heldout={counts['heldout']}, untouched={counts['untouched']}, "
            f"dev={counts['dev']}, selected={counts['selected']})."
        )
    lines.append("")

    # Claim test / paired bootstrap table
    if report["claim_tests"]:
        heading = (
            "## Development-Set Comparison (Paired Bootstrap Over Tasks)"
            if verdict == VERDICT_DEV_COMPARISON
            else "## Claim Test (Paired Bootstrap Over Tasks)"
        )
        lines.append(heading)
        lines.append("")
        lines.append(
            "| Split | Comparison | IA mean | Baseline mean | Diff (tasks / pp) | "
            "95% CI (tasks / pp) | Bar | CI low > 0 & > bar | Job IDs (IA / baseline) |"
        )
        lines.append("|---|---|---:|---:|---:|---:|---:|---|---|")
        order = (
            [s for s in ("all", "dev", "heldout") if s in report["claim_tests"]]
            if verdict == VERDICT_DEV_COMPARISON
            else [s for s in ("heldout", "untouched") if s in report["claim_tests"]]
        )
        for sname in order:
            for base in BASELINES:
                c = report["claim_tests"][sname][base]
                m = c["tasks"]
                lo, hi = c["ci95_tasks"]
                lo_p, hi_p = c["ci95_points"]
                tag = ""
                if sname == "untouched":
                    tag = " [robustness]"
                elif verdict == VERDICT_DEV_COMPARISON and sname == "heldout":
                    tag = " [<30 tasks]"
                label = f"`{sname}` ({m}){tag}"
                ia_str = f"{c['ia_mean_tasks']:.2f}/{m} ({_fmt_rate_pct(c['ia_mean_rate'])})" if m else "n/a"
                b_str = f"{c['baseline_mean_tasks']:.2f}/{m} ({_fmt_rate_pct(c['baseline_mean_rate'])})" if m else "n/a"
                diff_str = f"{c['diff_tasks']:+.2f} ({_fmt_pp(c['diff_rate'])})"
                ci_str = f"[{lo:+.2f}, {hi:+.2f}] ([{lo_p:+.1f}, {hi_p:+.1f}] pp)"
                bar_str = f"> {c['bar_tasks']:.2f} ({_fmt_pp(c['bar_rate'])})"
                if verdict == VERDICT_DEV_COMPARISON:
                    pass_str = "dev only"
                else:
                    pass_str = "**yes**" if c["passes"] else "no"
                jids = (
                    f"{_fmt_ids(c['ia_job_ids'], c['ia_job_names'])} / "
                    f"{_fmt_ids(c['baseline_job_ids'], c['baseline_job_names'])}"
                )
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
    rep_splits = SWEBV_REPORT_SPLITS if benchmark == BENCH_SWEBV else TB2_REPORT_SPLITS
    for sname in rep_splits:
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
            trial_med = fmt_duration(
                st["median_trial_agent_sec"] if st["median_trial_agent_sec"] is not None else st["median_trial_wall_sec"]
            )
            if st.get("median_job_wall_sec") is not None:
                wall_str = f"{trial_med} trial / {fmt_duration(st['median_job_wall_sec'])} job"
            else:
                wall_str = f"{trial_med} trial"
            jids = _fmt_ids(st["job_ids"], st["job_names"])
            lines.append(
                f"| `{sname}` ({n_tasks}) | `{h}` | {runs_str} | {mean_str} | {err_str} | "
                f"{cost_str} | {cpp_str} | {wall_str} | {jids} |"
            )
    lines.append("")
    # The ledger's spend is the cost above plus the attempts that didn't finish (cancelled by the window, or cut off),
    # whose tasks were run again; cost per clean pass leaves them out.
    lines.append("Spend in the ledger outside the cost above and cost per clean pass, on all tasks:")
    lines.append("")
    for h in H2H_HARNESSES:
        st = report["per_split"]["all"][h]
        n = sum(st["cancelled_attempts_per_run"])
        unpriced = st["cancelled_attempts_unpriced"]
        note = f", {unpriced} with no ledger entry" if unpriced else ""
        lines.append(
            f"- `{h}`: cancelled attempts: {fmt_usd(st['cancelled_cost_total_usd'])} "
            f"({n} attempt{'' if n == 1 else 's'}{note})"
        )
    lines.append("")

    # Drift check
    drift = report["drift"]
    if benchmark == BENCH_TB2 or drift["status"] != "not_provided":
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

    # Clean-pass adjustments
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
    parser.add_argument("--ia", nargs="+", default=[], help="Invincible-agent job directories")
    parser.add_argument("--droid", nargs="+", default=[], help="Droid baseline job directories")
    parser.add_argument("--claude-code", nargs="+", default=[], dest="claude_code",
                        help="Claude Code baseline job directories")
    parser.add_argument("--drift", type=Path, help="Old-IA drift check job directory (TB2)")
    parser.add_argument("--drift-baseline", nargs="+", default=[], dest="drift_baseline",
                        help="Old-IA repeat job directories for drift comparison")
    parser.add_argument("--splits", type=Path, default=DEFAULT_SPLITS,
                        help=f"Splits JSON file (TB2 or SWE-bench Verified; default: {DEFAULT_SPLITS})")
    parser.add_argument("--ledger", nargs="+", default=[],
                        help="Spend ledger JSONL file(s); auto-discovers <root>/state/spend-<label>.jsonl too")
    parser.add_argument("--state-dir", type=Path, dest="state_dir",
                        help="Directory containing spend-*.jsonl ledger files")
    parser.add_argument("--overlay", type=Path, default=None,
                        help="Benchmark-block Compose overlay (defaults by benchmark)")
    parser.add_argument("--tasks-dir", type=Path, default=DEFAULT_TASKS_DIR,
                        help="Optional Harbor task cache for contamination / swebench_scan")
    parser.add_argument("--expected-runs", type=int, default=DEFAULT_EXPECTED_RUNS,
                        help=f"Required complete runs per harness (default: {DEFAULT_EXPECTED_RUNS})")
    parser.add_argument("--min-heldout", type=int, default=MIN_HELDOUT_FOR_BEST,
                        help=f"Minimum held-out tasks required before BEST can be declared (default: {MIN_HELDOUT_FOR_BEST})")
    parser.add_argument("--bar-num", type=float, default=None,
                        help="Numerator of pre-stated bar rate (default: 3.6 for TB2, 4.0 for SWE-bench)")
    parser.add_argument("--bar-den", type=float, default=None,
                        help="Denominator of pre-stated bar rate (default: 89 for TB2, 100 for SWE-bench)")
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
        ia_dirs=_parse_run_specs(args.ia),
        droid_dirs=_parse_run_specs(args.droid),
        cc_dirs=_parse_run_specs(args.claude_code),
        splits=splits,
        drift_dir=args.drift,
        drift_baseline_dirs=_parse_run_specs(args.drift_baseline),
        ledger_files=_flatten_paths(args.ledger),
        state_dir=args.state_dir,
        overlay=args.overlay,
        tasks_dir=args.tasks_dir,
        expected_runs=args.expected_runs,
        bar_num=args.bar_num,
        bar_den=args.bar_den,
        min_heldout=args.min_heldout,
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
