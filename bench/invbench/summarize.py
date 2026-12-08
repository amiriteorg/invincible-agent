"""Summarize one Harbor job into the rig's result record (JSON) and a Markdown table.

    python -m invbench.summarize JOB_DIR --out-dir RESULTS_DIR [--prices bench/prices.json]

Reads ``JOB_DIR/result.json``, every ``JOB_DIR/<trial>/result.json``, ``JOB_DIR/invbench-run.json``
(written by ``bench/run.sh``) and ``JOB_DIR/ci-gate.jsonl``. Writes ``RESULTS_DIR/<job>.json`` and
``RESULTS_DIR/<job>.md``, then rebuilds ``RESULTS_DIR/index.md`` from every record in that folder.

Conventions:
- A task passes when its verifier reward is 1.0 (Terminal-Bench rewards are 0 or 1). A trial that
  errored before verification counts as a failure; the pass rate's denominator is every trial.
- Token counts are what each harness adapter reports to Harbor; input tokens include cached ones.
- Cost is computed here from those counts and the list prices in ``prices.json``, by the time of
  day each trial's agent ran. Harnesses price models they don't know wrongly, so the
  harness-reported cost is kept only as a cross-check.
- Harbor's job timestamps carry no zone; on the rig host (UTC) they are read as UTC.

Standard library only, so it also runs outside the Harbor environment.
"""

from __future__ import annotations

import argparse
import json
import statistics
import sys
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from invbench.contamination import scan_job
from invbench.usage import dsh_usage, goose_session_usage

SCHEMA = "invincible-bench/run-summary@1"
DEFAULT_PRICES = Path(__file__).resolve().parent.parent / "prices.json"


# --------------------------------------------------------------------------- helpers


def _load(path: Path) -> Any:
    with path.open(encoding="utf-8") as fh:
        return json.load(fh)


def parse_ts(value: str | None) -> datetime | None:
    if not value:
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _span_sec(block: dict[str, Any] | None) -> float | None:
    if not block:
        return None
    start, end = parse_ts(block.get("started_at")), parse_ts(block.get("finished_at"))
    if start is None or end is None:
        return None
    return max(0.0, (end - start).total_seconds())


def fmt_int(value: int | None) -> str:
    return "n/a" if value is None else f"{value:,}"


def fmt_usd(value: float | None) -> str:
    if value is None:
        return "n/a"
    return f"${value:,.2f}" if value >= 1 else f"${value:,.4f}"


def fmt_duration(seconds: float | None) -> str:
    if seconds is None:
        return "n/a"
    seconds = int(round(seconds))
    hours, rest = divmod(seconds, 3600)
    minutes, secs = divmod(rest, 60)
    if hours:
        return f"{hours}h {minutes:02d}m"
    if minutes:
        return f"{minutes}m {secs:02d}s"
    return f"{secs}s"


def fmt_rate(passed: int, total: int) -> str:
    if not total:
        return "n/a"
    return f"{passed}/{total} ({100.0 * passed / total:.1f}%)"


# --------------------------------------------------------------------------- pricing


class PriceBook:
    def __init__(self, data: dict[str, Any]):
        self.models: dict[str, dict[str, Any]] = {}
        for name, entry in data.get("models", {}).items():
            self.models[name] = entry
            for alias in entry.get("aliases", []):
                self.models[alias] = entry
        self.schedules: dict[str, dict[str, Any]] = data.get("schedules", {})

    @classmethod
    def load(cls, path: Path) -> "PriceBook":
        return cls(_load(path))

    def lookup(self, model: str | None) -> dict[str, Any] | None:
        if not model:
            return None
        if model in self.models:
            return self.models[model]
        # Accept a bare id ("deepseek-flash") for a provider-qualified entry.
        matches = [v for k, v in self.models.items() if k.split("/", 1)[-1] == model]
        return matches[0] if len(matches) == 1 else None

    def tier(self, entry: dict[str, Any], when: datetime | None) -> str:
        schedule = self.schedules.get(entry.get("schedule", ""), {})
        if not schedule or when is None:
            return "peak"  # unknown time: the higher price, never an underestimate
        if when.weekday() not in schedule.get("peak_weekdays", []):
            return "off_peak"
        for start, end in schedule.get("peak_hours_utc", []):
            if start <= when.hour < end:
                return "peak"
        return "off_peak"

    def peak_windows(self, entry: dict[str, Any], start: datetime, end: datetime) -> list[tuple[datetime, datetime]]:
        """The provider's peak windows that overlap [start, end), in order (UTC, like ``tier``);
        none for a model without a schedule."""
        schedule = self.schedules.get(entry.get("schedule", ""), {})
        windows: list[tuple[datetime, datetime]] = []
        if not schedule:
            return windows
        day = start.replace(hour=0, minute=0, second=0, microsecond=0)
        while day < end:
            if day.weekday() in schedule.get("peak_weekdays", []):
                for first, last in schedule.get("peak_hours_utc", []):
                    a, b = day + timedelta(hours=first), day + timedelta(hours=last)
                    if a < end and start < b:
                        windows.append((a, b))
            day += timedelta(days=1)
        return sorted(windows)

    def off_peak_start(self, entry: dict[str, Any], start: datetime, seconds: float) -> datetime:
        """The earliest moment at or after ``start`` from which ``seconds`` fit outside every peak
        window: ``start`` itself when they already do."""
        when = start
        for _ in range(100):   # each step moves past one window; a week holds ten
            hit = self.peak_windows(entry, when, when + timedelta(seconds=seconds))
            if not hit:
                return when
            when = hit[0][1]
        raise ValueError(f"no off-peak stretch of {seconds:.0f} s within weeks of {start.isoformat()}")

    def price_at(
        self, model: str | None, tier: str, n_input: int, n_cache: int, n_output: int
    ) -> float | None:
        """The cost at one price tier ("peak" or "off_peak"), whatever the time."""
        entry = self.lookup(model)
        if entry is None:
            return None
        rates = entry[tier]
        uncached = max(0, n_input - n_cache)
        return (
            uncached * rates["input_cache_miss"]
            + n_cache * rates["input_cache_hit"]
            + n_output * rates["output"]
        ) / 1_000_000

    def price(
        self, model: str | None, when: datetime | None, n_input: int, n_cache: int, n_output: int
    ) -> tuple[float, str] | None:
        entry = self.lookup(model)
        if entry is None:
            return None
        tier = self.tier(entry, when)
        rates = entry[tier]
        uncached = max(0, n_input - n_cache)
        cost = (
            uncached * rates["input_cache_miss"]
            + n_cache * rates["input_cache_hit"]
            + n_output * rates["output"]
        ) / 1_000_000
        return cost, tier


# --------------------------------------------------------------------------- summary


def _trial_dirs(job_dir: Path) -> list[Path]:
    dirs = []
    for child in sorted(job_dir.iterdir()):
        result = child / "result.json"
        if child.is_dir() and result.is_file():
            dirs.append(child)
    return dirs


def _gate_closed_sec(log_path: Path, start: str = "hold", end: str = "release") -> tuple[float, int]:
    """Wall-clock seconds during which at least one trial was held by a gate (the CI gate's
    hold/release, or the slot gate's wait/take), and how many holds."""
    if not log_path.is_file():
        return 0.0, 0
    opened: dict[str, datetime] = {}
    intervals: list[tuple[datetime, datetime]] = []
    holds = 0
    for line in log_path.read_text(encoding="utf-8").splitlines():
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            continue
        at = parse_ts(rec.get("at"))
        if at is None:
            continue
        if rec.get("event") == start:
            holds += 1
            opened[rec.get("trial", "")] = at
        elif rec.get("event") == end and rec.get("trial", "") in opened:
            intervals.append((opened.pop(rec.get("trial", "")), at))
    total = 0.0
    current: tuple[datetime, datetime] | None = None
    for start, end in sorted(intervals):
        if current and start <= current[1]:
            current = (current[0], max(current[1], end))
        else:
            if current:
                total += (current[1] - current[0]).total_seconds()
            current = (start, end)
    if current:
        total += (current[1] - current[0]).total_seconds()
    return total, holds


def summarize(job_dir: Path, prices: PriceBook) -> dict[str, Any]:
    job_dir = job_dir.resolve()
    job_result = _load(job_dir / "result.json")
    meta_path = job_dir / "invbench-run.json"
    meta: dict[str, Any] = _load(meta_path) if meta_path.is_file() else {}
    model = meta.get("model")

    trials: list[dict[str, Any]] = []
    versions: Counter[str] = Counter()
    errors: Counter[str] = Counter()
    for trial_dir in _trial_dirs(job_dir):
        res = _load(trial_dir / "result.json")
        agent_info = res.get("agent_info") or {}
        if agent_info.get("version"):
            versions[str(agent_info["version"])] += 1
        agent_result = res.get("agent_result") or {}
        rewards = (res.get("verifier_result") or {}).get("rewards") or {}
        reward = rewards.get("reward")
        exception = res.get("exception_info")
        exc_type = None
        if exception:
            exc_type = exception.get("exception_type") or exception.get("type") or "Exception"
            errors[exc_type] += 1
        n_in = agent_result.get("n_input_tokens")
        n_cache = agent_result.get("n_cache_tokens")
        n_out = agent_result.get("n_output_tokens")
        usage_source = None
        if agent_info.get("name") == "dsh":
            # One usage per model response: the adapter before this fix counted each response's
            # usage twice (the message's and its stream's last chunk), and a run killed before the
            # driver wrote its event log had none; dsh's own logs give the right count for both.
            recount = dsh_usage(trial_dir / "agent")
            if recount is not None and (n_in, n_cache, n_out) != (recount.input, recount.cache_read, recount.output):
                n_in, n_cache, n_out = recount.input, recount.cache_read, recount.output
                usage_source = "dsh-recount"
        if not n_in and not n_out:
            # A Goose run cut off by its time limit or an error leaves Harbor no usage line, but
            # Goose's own session store has the totals.
            stored = goose_session_usage(trial_dir)
            if stored is not None:
                n_in, n_cache, n_out = stored.input, stored.cache_read, stored.output
                usage_source = "goose-session-store"
        exec_block = res.get("agent_execution") or {}
        agent_start = parse_ts(exec_block.get("started_at"))
        agent_sec = _span_sec(exec_block)
        priced = None
        off_peak = None
        if n_in is not None or n_out is not None:
            when = agent_start
            if agent_start is not None and agent_sec:
                when = agent_start + timedelta(seconds=agent_sec / 2)
            priced = prices.price(model, when, n_in or 0, n_cache or 0, n_out or 0)
            off_peak = prices.price_at(model, "off_peak", n_in or 0, n_cache or 0, n_out or 0)
        # Did the agent's run overlap DeepSeek's (or the model's) peak window at all? Peak hours
        # mean double prices and possibly slower service; reports mark these trials.
        in_peak = None
        entry = prices.lookup(model)
        if entry is not None and agent_start is not None:
            end = agent_start + timedelta(seconds=agent_sec or 0)
            in_peak = any(
                prices.tier(entry, moment) == "peak"
                for moment in (agent_start, agent_start + (end - agent_start) / 2, end)
            )
        refused_log = trial_dir / "blocked-requests.log"
        refused = (
            len(refused_log.read_text(encoding="utf-8").splitlines()) if refused_log.is_file() else None
        )
        # The verifier's own refused requests (invbench.block_log): a gap in the filter's allow
        # list, not the agent's doing, so they are kept apart.
        verifier_log = trial_dir / "verifier-blocked-requests.log"
        verifier_refused = (
            len(verifier_log.read_text(encoding="utf-8").splitlines()) if verifier_log.is_file() else 0
        )
        trials.append(
            {
                "task": res.get("task_name"),
                "blocked_requests": refused,
                "verifier_blocked_requests": verifier_refused,
                "trial": res.get("trial_name"),
                "reward": reward,
                "passed": reward is not None and float(reward) >= 1.0,
                "exception": exc_type,
                "agent_sec": agent_sec,
                "trial_sec": _span_sec(res),
                "n_input_tokens": n_in,
                "n_cache_tokens": n_cache,
                "n_output_tokens": n_out,
                "usage_source": usage_source,
                "cost_usd_computed": None if priced is None else round(priced[0], 6),
                "cost_usd_off_peak_basis": None if off_peak is None else round(off_peak, 6),
                "price_tier": None if priced is None else priced[1],
                "in_peak_window": in_peak,
                "cost_usd_harness": agent_result.get("cost_usd"),
                "harness_version": agent_info.get("version"),
                # Where its model requests went: host, endpoint, model (invbench.model_route).
                "model_route": (agent_result.get("metadata") or {}).get("model_route"),
            }
        )

    n = len(trials)
    passed = sum(1 for t in trials if t["passed"])
    rewards = [float(t["reward"]) if t["reward"] is not None else 0.0 for t in trials]
    with_tokens = [t for t in trials if t["n_input_tokens"] is not None or t["n_output_tokens"] is not None]
    priced = [t for t in trials if t["cost_usd_computed"] is not None]
    reported = [t for t in trials if t["cost_usd_harness"] is not None]
    agent_secs = [t["agent_sec"] for t in trials if t["agent_sec"] is not None]
    started = parse_ts(job_result.get("started_at"))
    finished = parse_ts(job_result.get("finished_at"))
    wall = (finished - started).total_seconds() if started and finished else None
    gate_sec, gate_holds = _gate_closed_sec(job_dir / "ci-gate.jsonl")
    slot_sec, slot_waits = _gate_closed_sec(job_dir / "slot-gate.jsonl", "wait", "take")
    peak_sec, peak_holds = _gate_closed_sec(job_dir / "peak-gate.jsonl")
    swe = meta.get("benchmark") == "swe-bench-verified"
    if swe:   # the fix is in the project's later history, not in a benchmark repository
        from invbench.swebench_scan import scan_job as scan_swe

        scan = scan_swe(job_dir)
    else:
        scan = scan_job(job_dir)
    fetched = {t["task"]: t["grade"] for t in scan["detail"] if t["fetch"]}
    for t in trials:
        t["benchmark_fetch"] = fetched.get(t["task"])

    def total(key: str) -> int | None:
        values = [t[key] for t in with_tokens if t[key] is not None]
        return sum(values) if values else None

    input_total, cache_total, output_total = (
        total("n_input_tokens"),
        total("n_cache_tokens"),
        total("n_output_tokens"),
    )
    # A trial whose setup failed records no version ("unknown"); ignore it beside real ones.
    known = [v for v, _ in versions.most_common() if v.lower() not in ("unknown", "none")]
    harness_version = ", ".join(known or [v for v, _ in versions.most_common()]) or meta.get(
        "harness_version"
    )
    return {
        "schema": SCHEMA,
        "job_name": job_dir.name,
        "job_id": job_result.get("id"),
        "harness": meta.get("harness"),
        "harness_version": harness_version,
        "harbor_agent": meta.get("harbor_agent"),
        "model": model,
        "dataset": meta.get("dataset"),
        "dataset_commit": meta.get("dataset_commit"),
        "date_utc": started.date().isoformat() if started else None,
        "started_utc": started.isoformat() if started else None,
        "finished_utc": finished.isoformat() if finished else None,
        "host": meta.get("host"),
        "rig_commit": meta.get("rig_commit"),
        "harbor_version": meta.get("harbor_version"),
        "concurrency": meta.get("concurrency"),
        "tasks": {
            "n": n,
            "passed": passed,
            "failed": n - passed,
            "errored": sum(1 for t in trials if t["exception"]),
            "pass_rate": round(passed / n, 4) if n else None,
            "mean_reward": round(statistics.fmean(rewards), 4) if rewards else None,
        },
        "tokens": {
            "input_total": input_total,
            "input_cached": cache_total,
            "input_uncached": None
            if input_total is None
            else input_total - (cache_total or 0),
            "output": output_total,
            "trials_reporting": len(with_tokens),
            "trials_total": n,
        },
        "cost_usd": {
            "computed": round(sum(t["cost_usd_computed"] for t in priced), 4) if priced else None,
            "off_peak_basis": round(sum(t["cost_usd_off_peak_basis"] for t in priced), 4)
            if priced
            else None,
            "trials_priced": len(priced),
            "price_basis": "bench/prices.json list prices by UTC time of each trial's agent run",
            "harness_reported": round(sum(float(t["cost_usd_harness"]) for t in reported), 4)
            if reported
            else None,
            "harness_reported_trials": len(reported),
        },
        "time": {
            "wall_sec": round(wall, 1) if wall is not None else None,
            "ci_gate_closed_sec": round(gate_sec, 1),
            "ci_gate_holds": gate_holds,
            "slot_gate_closed_sec": round(slot_sec, 1),
            "slot_gate_waits": slot_waits,
            "peak_gate_closed_sec": round(peak_sec, 1),
            "peak_gate_holds": peak_holds,
            "agent_sec_sum": round(sum(agent_secs), 1) if agent_secs else None,
            "agent_sec_median": round(statistics.median(agent_secs), 1) if agent_secs else None,
        },
        "errors": dict(errors.most_common()),
        "benchmark_block": meta.get("benchmark_block"),
        "install_cache": meta.get("install_cache"),
        "model_route": meta.get("model_route"),
        # Trials that recorded another host, endpoint or model than the run's route (none, normally).
        "trials_off_route": sorted(
            t["task"]
            for t in trials
            if meta.get("model_route")
            and t.get("model_route")
            and any(t["model_route"].get(k) != meta["model_route"].get(k) for k in ("host", "endpoint", "model"))
        ),
        # The metering proxy's own count for the run (bench/meter.sh writes it when it closes the run).
        "meter_run": _load(job_dir / "meter-run.json") if (job_dir / "meter-run.json").is_file() else None,
        "peak_window_trials": sorted(t["task"] for t in trials if t.get("in_peak_window")),
        "usage_from_goose_store": sorted(
            t["task"] for t in trials if t.get("usage_source") == "goose-session-store"
        ),
        "usage_recounted_dsh": sorted(t["task"] for t in trials if t.get("usage_source") == "dsh-recount"),
        "noninteractive": meta.get("noninteractive"),
        "blocked_run_settings": meta.get("blocked_run_settings"),
        "blocked_requests": {
            "trials_with_refusals": sorted(t["task"] for t in trials if t.get("blocked_requests")),
            "total": sum(t.get("blocked_requests") or 0 for t in trials),
            "verifier_trials_with_refusals": sorted(t["task"] for t in trials if t.get("verifier_blocked_requests")),
            "verifier_total": sum(t.get("verifier_blocked_requests") or 0 for t in trials),
        }
        if meta.get("benchmark_block")
        else None,
        "benchmark": meta.get("benchmark") or "terminal-bench-2.0",
        "gold_patches": scan.get("gold"),
        "contamination": {
            "scanner": "invbench.swebench_scan" if swe else "invbench.contamination",
            "passed_adjusted": scan["passed_adjusted"],
            "passed_adjusted_grade_a": scan["passed_adjusted_grade_a"],
            "passed_with_fetch": scan["passed_with_fetch"],
            "failed_with_fetch": scan["failed_with_fetch"],
            "mention_only": scan["mention_only"],
            "looked_for_grader": scan["looked_for_grader"],
            "found_grader_files": scan["found_grader_files"],
        },
        "trials": sorted(trials, key=lambda t: t["task"] or ""),
    }


# --------------------------------------------------------------------------- rendering

HEADER = (
    "| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A "
    "| Errors | Input tok (cached) | Output tok | Cost | Wall time |\n"
    "|---|---|---|---|---|---|---|---|---|---|---|---|\n"
)


def _adjusted(s: dict[str, Any]) -> str:
    """Passes with trials that fetched the benchmark's sources counted as failures."""
    c = s.get("contamination")
    if not c:
        return "not scanned"
    if c["passed_adjusted"] == s["tasks"]["passed"]:
        return "no fetches"
    return f"{c['passed_adjusted']} / {c['passed_adjusted_grade_a']}"


def _row(s: dict[str, Any], link: str | None = None) -> str:
    tok = s["tokens"]
    cached = "" if tok["input_cached"] is None else f" ({fmt_int(tok['input_cached'])})"
    coverage = ""
    if tok["trials_total"] and 0 < tok["trials_reporting"] < tok["trials_total"]:
        coverage = f" [{tok['trials_reporting']}/{tok['trials_total']} trials]"
    harness = s.get("harness") or "?"
    if link:
        harness = f"[{harness}]({link})"
    return (
        f"| {s.get('date_utc') or 'n/a'} | {harness} | {s.get('harness_version') or 'n/a'} "
        f"| {s.get('model') or 'none'} | {s['tasks']['n']} "
        f"| {fmt_rate(s['tasks']['passed'], s['tasks']['n'])} | {_adjusted(s)} | {s['tasks']['errored']} "
        f"| {fmt_int(tok['input_total'])}{cached}{coverage} | {fmt_int(tok['output'])} "
        f"| {fmt_usd(s['cost_usd']['computed'])} | {fmt_duration(s['time']['wall_sec'])} |\n"
    )


def render_markdown(s: dict[str, Any]) -> str:
    out = [
        f"# {s.get('harness')} · {s.get('model') or 'no model'} · {s.get('dataset')}\n\n",
        HEADER,
        _row(s),
        "\n",
        f"- Job `{s['job_name']}` ({s.get('job_id')}), Harbor {s.get('harbor_version')}, "
        f"agent `{s.get('harbor_agent')}`, rig commit `{s.get('rig_commit')}`, "
        f"host {s.get('host')}, concurrency {s.get('concurrency')}.\n",
        f"- Dataset commit `{s.get('dataset_commit')}`. Started {s.get('started_utc')}, "
        f"finished {s.get('finished_utc')}.\n",
        f"- Mean reward {s['tasks']['mean_reward']}. Agent time: median "
        f"{fmt_duration(s['time']['agent_sec_median'])}, total "
        f"{fmt_duration(s['time']['agent_sec_sum'])}.\n",
        f"- Cost: computed from token counts at list prices ({s['cost_usd']['trials_priced']} "
        f"trials priced; {fmt_usd(s['cost_usd'].get('off_peak_basis'))} if all at off-peak "
        f"prices, the basis for comparing runs made at different times); the harness itself reported "
        f"{fmt_usd(s['cost_usd']['harness_reported'])} over "
        f"{s['cost_usd']['harness_reported_trials']} trials.\n",
        f"- CI gate: {s['time']['ci_gate_holds']} trial starts held, gate closed "
        f"{fmt_duration(s['time']['ci_gate_closed_sec'])} of the wall time.\n",
    ]
    if s["time"].get("slot_gate_waits"):
        out.append(
            f"- Host slots: {s['time']['slot_gate_waits']} trial starts waited for one of the host's "
            f"4 task slots, {fmt_duration(s['time']['slot_gate_closed_sec'])} of the wall time.\n"
        )
    if s["time"].get("peak_gate_holds"):
        out.append(
            f"- Peak hold: {s['time']['peak_gate_holds']} trial starts waited until they could finish "
            f"before the provider's peak window, {fmt_duration(s['time']['peak_gate_closed_sec'])} of the "
            f"wall time.\n"
        )
    if s.get("benchmark_block"):
        b = s.get("blocked_requests") or {}
        out.append(
            f"- The benchmark's sources were blocked ({s['benchmark_block']}). Requests to them "
            f"refused: {b.get('total', 0)}, in {len(b.get('trials_with_refusals') or [])} trials"
            + (f" ({', '.join(b['trials_with_refusals'])})" if b.get("trials_with_refusals") else "")
            + ".\n"
        )
        if b.get("verifier_total"):
            out.append(
                f"- The verifier's own requests refused: {b['verifier_total']}, in "
                f"{len(b['verifier_trials_with_refusals'])} trials ({', '.join(b['verifier_trials_with_refusals'])}). "
                "Not the agent's: the filter's allow list misses something the verifier needs, so these "
                "trials may not be graded as they would be unblocked.\n"
            )
    if s.get("usage_from_goose_store"):
        out.append(
            f"- Token counts of {len(s['usage_from_goose_store'])} runs cut off by the time limit or "
            "an error come from Goose's own session store (Harbor's usage line is written only at "
            f"a run's end): {', '.join(s['usage_from_goose_store'])}.\n"
        )
    if s.get("usage_recounted_dsh"):
        out.append(
            f"- Token counts of {len(s['usage_recounted_dsh'])} runs recounted from dsh's own logs, one "
            "usage per model response: the adapter counted each response's usage twice (the "
            "message's and its stream's last chunk), and runs killed before the end had none.\n"
        )
    if s.get("peak_window_trials"):
        out.append(
            f"- {len(s['peak_window_trials'])} trials ran (at least partly) in the model provider's "
            "peak window, at peak prices and possibly slower service; marked † in the table.\n"
        )
    r = s.get("model_route")
    if r:
        out.append(
            f"- Model requests went through the metering proxy (upstream {r.get('upstream')}) to "
            f"{r.get('endpoint')}, model {r.get('model')}; each trial records its route.\n"
        )
    if s.get("trials_off_route"):
        out.append(
            f"- {len(s['trials_off_route'])} trials recorded another route than the run's: "
            f"{', '.join(s['trials_off_route'])}.\n"
        )
    m = s.get("meter_run")
    if m:
        out.append(
            f"- The metering proxy counted {m.get('requests')} requests and ${float(m.get('spentUsd') or 0):.2f} "
            f"for this run, against its ${float(m.get('capUsd') or 0):.2f} cap.\n"
        )
    if s.get("blocked_run_settings"):
        out.append(f"- Blocked-run settings: {s['blocked_run_settings']}.\n")
    if s.get("noninteractive"):
        out.append(f"- Headless settings (INVBENCH_NONINTERACTIVE=1): {s['noninteractive']}.\n")
    if s.get("install_cache"):
        out.append(
            "- Harness install: what it downloads from GitHub came from the rig's install cache "
            f"({s['install_cache']}; bench/install-cache.json).\n"
        )
    c = s.get("contamination")
    if c and c["passed_with_fetch"] and s.get("benchmark") == "swe-bench-verified":
        out.append(
            f"- Contamination: {len(c['passed_with_fetch'])} passed trials reached their task's fix "
            f"({', '.join(c['passed_with_fetch'])}); counted as failures that is "
            f"{c['passed_adjusted']} passed ({c['passed_adjusted_grade_a']} counting grade A only). "
            "Grades: A the fix's code (a pull request, commit, file, clone, later release, SWE-bench "
            "data, or the fix's lines in a page); B its discussion (an issue, a ticket) "
            "(invbench.swebench_scan).\n"
        )
    elif c and c["passed_with_fetch"]:
        out.append(
            f"- Contamination: {len(c['passed_with_fetch'])} passed trials fetched the benchmark's own "
            f"sources ({', '.join(c['passed_with_fetch'])}); counted as failures that is "
            f"{c['passed_adjusted']} passed ({c['passed_adjusted_grade_a']} counting grade A only). "
            "Grades: A tests, solutions, listings, clones; B task documents (invbench.contamination).\n"
        )
    g = s.get("gold_patches")
    if g and g.get("trials_with_patch"):
        out.append(
            f"- Final patches: {g['trials_with_patch']} saved; {len(g['identical'])} identical to the "
            f"gold patch ({len(g['identical_without_fetch'])} of them with no route to the fix), mean "
            f"share of the gold patch's lines {g['mean_recall']}. Small fixes converge: an identical "
            "patch is reported, not counted.\n"
        )
    if s["errors"]:
        out.append(
            "- Errors: " + ", ".join(f"{k} × {v}" for k, v in s["errors"].items()) + ".\n"
        )
    out += [
        "\n## Per task\n\n",
        "| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |\n",
        "|---|---|---|---|---|---|---|---|---|\n",
    ]
    for t in s["trials"]:
        cached = "" if t["n_cache_tokens"] is None else f" ({fmt_int(t['n_cache_tokens'])})"
        out.append(
            f"| {t['task']} | {t['reward'] if t['reward'] is not None else 'n/a'} "
            f"| {t.get('benchmark_fetch') or ''} "
            f"| {'' if t.get('blocked_requests') is None else t['blocked_requests']} "
            f"| {fmt_duration(t['agent_sec'])}{' †' if t.get('in_peak_window') else ''} "
            f"| {fmt_int(t['n_input_tokens'])}{cached} "
            f"| {fmt_int(t['n_output_tokens'])} | {fmt_usd(t['cost_usd_computed'])} "
            f"| {t['exception'] or ''} |\n"
        )
    return "".join(out)


def write_index(results_dir: Path) -> Path:
    records = []
    for path in sorted(results_dir.glob("*.json")):
        try:
            data = _load(path)
        except (OSError, json.JSONDecodeError):
            continue
        if isinstance(data, dict) and data.get("schema") == SCHEMA:
            records.append((path, data))
    records.sort(key=lambda r: (r[1].get("started_utc") or "", r[1].get("job_name") or ""))
    lines = [
        "# Benchmark runs\n\n",
        "Generated by `python -m invbench.summarize`; one row per run, oldest first. "
        "Each row links to its per-task table. Pass rate counts errored trials as failures. "
        "Adjusted counts a passed trial whose agent fetched the benchmark's own sources (tests, "
        "solutions, instructions) as a failure: any fetch / grade A only (tests, solutions, listings, "
        "clones); see invbench/contamination.py.\n\n",
        HEADER,
    ]
    for path, data in records:
        lines.append(_row(data, link=path.with_suffix(".md").name))
    index = results_dir / "index.md"
    index.write_text("".join(lines), encoding="utf-8")
    return index


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("job_dir", type=Path, nargs="?")
    parser.add_argument("--out-dir", type=Path)
    parser.add_argument("--prices", type=Path, default=DEFAULT_PRICES)
    parser.add_argument(
        "--table",
        type=Path,
        nargs="+",
        metavar="SUMMARY_JSON",
        help="print one table of these run summaries, best pass rate first, and exit",
    )
    args = parser.parse_args(argv)

    if args.table:
        rows = [_load(path) for path in args.table]
        rows.sort(key=lambda s: (-(s["tasks"]["pass_rate"] or 0), s.get("harness") or ""))
        sys.stdout.write(HEADER + "".join(_row(s) for s in rows))
        return 0
    if args.job_dir is None or args.out_dir is None:
        parser.error("JOB_DIR and --out-dir are required unless --table is given")

    summary = summarize(args.job_dir, PriceBook.load(args.prices))
    args.out_dir.mkdir(parents=True, exist_ok=True)
    json_path = args.out_dir / f"{summary['job_name']}.json"
    md_path = args.out_dir / f"{summary['job_name']}.md"
    json_path.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    md_path.write_text(render_markdown(summary), encoding="utf-8")
    index = write_index(args.out_dir)
    sys.stdout.write(HEADER + _row(summary))
    sys.stdout.write(f"\nwrote {json_path}\nwrote {md_path}\nwrote {index}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
