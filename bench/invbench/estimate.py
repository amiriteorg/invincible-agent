"""Project a full Terminal-Bench 2.0 run (time and cost) from smoke-run summaries.

    python -m invbench.estimate RESULT_JSON... [--tasks-dir DIR] [--concurrency 4]

For each harness, from its smoke trials:
- agent time scales by timeout: each trial used some fraction of its task's agent timeout, and
  the full run is projected as the mean fraction times the sum of all 89 tasks' timeouts (the
  smoke tasks are 15-minute ones; the full set also has 30- to 200-minute tasks);
- overhead (container start, install, verification) is the mean per trial, times 89;
- wall time is (agent time + overhead) / concurrency, and at least the longest task at the same
  share of its timeout;
- cost scales with agent time, at the smoke runs' observed cost per agent-second, priced both
  off-peak and peak (DeepSeek's peak price is double);
- the ceiling is every task running to its timeout: wall time and peak-price cost.

It is a rough guide from a handful of tasks, not a measurement; the full run is the measurement.
Standard library only.
"""

from __future__ import annotations

import argparse
import json
import statistics
import sys
import tomllib
from pathlib import Path
from typing import Any

from invbench.summarize import PriceBook, fmt_duration, fmt_usd, DEFAULT_PRICES

RIG_DIR = Path(__file__).resolve().parent.parent
ORDER_FILE = RIG_DIR / "datasets" / "terminal-bench-2.0.order"
DEFAULT_TASKS_DIR = Path("/srv/invincible-bench/home/.cache/harbor/tasks")


def task_timeouts(tasks_dir: Path) -> dict[str, float]:
    """Agent timeout (seconds) for each Terminal-Bench 2.0 task in Harbor's task cache."""
    wanted = {
        line.strip()
        for line in ORDER_FILE.read_text().splitlines()
        if line.strip() and not line.startswith("#")
    }
    out: dict[str, float] = {}
    for toml_path in tasks_dir.glob("*/*/task.toml"):
        name = toml_path.parent.name
        if name in wanted:
            data = tomllib.loads(toml_path.read_text())
            out[name] = float(data.get("agent", {}).get("timeout_sec") or 0)
    missing = wanted - out.keys()
    if missing:
        raise SystemExit(f"{len(missing)} tasks missing from {tasks_dir}; run setup-ultra.sh first")
    return out


def project(summary: dict[str, Any], timeouts: dict[str, float], prices: PriceBook,
            concurrency: int) -> dict[str, Any]:
    trials = [t for t in summary["trials"] if t.get("agent_sec") is not None]
    if not trials:
        raise ValueError(f"{summary['job_name']}: no trial has an agent time")
    fractions = [min(1.0, t["agent_sec"] / timeouts[t["task"]]) for t in trials]
    overheads = [max(0.0, (t["trial_sec"] or 0) - t["agent_sec"]) for t in trials]
    share = statistics.fmean(fractions)
    overhead = statistics.fmean(overheads)
    agent_full = share * sum(timeouts.values())
    overhead_full = overhead * len(timeouts)
    longest = max(timeouts.values())
    wall = max((agent_full + overhead_full) / concurrency, share * longest + overhead)
    wall_ceiling = max(
        (sum(timeouts.values()) + overhead_full) / concurrency, longest + overhead
    )

    agent_smoke = sum(t["agent_sec"] for t in trials)
    tokens = {k: sum(t.get(k) or 0 for t in trials) for k in
              ("n_input_tokens", "n_cache_tokens", "n_output_tokens")}
    scale = agent_full / agent_smoke if agent_smoke else 0.0
    ceiling_scale = sum(timeouts.values()) / agent_smoke if agent_smoke else 0.0
    costs = {}
    ceiling_cost = None
    entry = prices.lookup(summary.get("model"))
    for tier in ("off_peak", "peak"):
        if entry is None or not tokens["n_input_tokens"] and not tokens["n_output_tokens"]:
            costs[tier] = None
            continue
        rates = entry[tier]
        smoke_cost = (
            (tokens["n_input_tokens"] - tokens["n_cache_tokens"]) * rates["input_cache_miss"]
            + tokens["n_cache_tokens"] * rates["input_cache_hit"]
            + tokens["n_output_tokens"] * rates["output"]
        ) / 1_000_000
        costs[tier] = smoke_cost * scale
        if tier == "peak":
            ceiling_cost = smoke_cost * ceiling_scale
    return {
        "harness": summary.get("harness"),
        "model": summary.get("model"),
        "smoke_trials": len(trials),
        "smoke_pass": f"{summary['tasks']['passed']}/{summary['tasks']['n']}",
        "mean_timeout_fraction": round(share, 3),
        "agent_hours": round(agent_full / 3600, 1),
        "wall_hours": round(wall / 3600, 1),
        "wall_hours_ceiling": round(wall_ceiling / 3600, 1),
        "tokens_millions": round(tokens["n_input_tokens"] * scale / 1e6, 1),
        "cost_usd_off_peak": None if costs["off_peak"] is None else round(costs["off_peak"], 2),
        "cost_usd_peak": None if costs["peak"] is None else round(costs["peak"], 2),
        "cost_usd_ceiling_peak": None if ceiling_cost is None else round(ceiling_cost, 2),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("results", type=Path, nargs="+", help="run summary JSON files")
    parser.add_argument("--tasks-dir", type=Path, default=DEFAULT_TASKS_DIR)
    parser.add_argument("--concurrency", type=int, default=4)
    parser.add_argument("--prices", type=Path, default=DEFAULT_PRICES)
    args = parser.parse_args(argv)

    timeouts = task_timeouts(args.tasks_dir)
    prices = PriceBook.load(args.prices)
    rows = [project(json.loads(p.read_text()), timeouts, prices, args.concurrency)
            for p in args.results]
    print(
        f"Projected full Terminal-Bench 2.0 run: {len(timeouts)} tasks, one sample each, "
        f"concurrency {args.concurrency}, agent timeouts summing to "
        f"{fmt_duration(sum(timeouts.values()))}.\n"
    )
    print(
        "| Harness | Smoke pass | Timeout used | Agent time | Wall time | Input tok "
        "| Cost off-peak | Cost peak | Ceiling: wall, cost at peak |"
    )
    print("|---|---|---|---|---|---|---|---|---|")
    for r in rows:
        print(
            f"| {r['harness']} | {r['smoke_pass']} | {r['mean_timeout_fraction']:.0%} "
            f"| {r['agent_hours']} h | {r['wall_hours']} h | {r['tokens_millions']}M "
            f"| {fmt_usd(r['cost_usd_off_peak'])} | {fmt_usd(r['cost_usd_peak'])} "
            f"| {r['wall_hours_ceiling']} h, {fmt_usd(r['cost_usd_ceiling_peak'])} |"
        )
    json.dump(rows, sys.stderr, indent=2)
    sys.stderr.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
