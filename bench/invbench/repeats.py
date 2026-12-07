"""Repeat runs: each harness's score over several runs of the same tasks, how much a run varies,
and how far apart the harnesses are once that is counted.

    python -m invbench.repeats HARNESS=RUN.json,RUN.json[,...] ... [--oracle-fails FILE] [--json OUT]

Each RUN.json is a run summary (``invbench.summarize``). A task's outcome in one run is a coin flip
with its own chance p of passing; one run's score is the sum of the flips, so it varies from run to
run by sqrt(sum p(1-p)) tasks. With N runs, p is estimated per task (k passes of n runs), and
``sum p(1-p) * n/(n-1)`` estimates the variance of one run's score (``run_variance``). Two runs of
one harness disagree on twice that many tasks on average (``disagree_per_run_pair``, also counted
directly over every pair of runs).

The intervals hold the 89 tasks fixed: they say how far the harnesses' scores could move if they
were run again on these tasks, which is the question "which harness does better on this benchmark".
They do not cover which tasks happen to be in it; ``task_sampling_se`` gives that wider error for a
difference (the spread of the per-task differences across the tasks), for "which does better on
tasks like these". Scores are given on all tasks and without the tasks whose oracle fails now.
Standard library only.
"""

from __future__ import annotations

import argparse
import itertools
import json
import math
import statistics
import sys
from pathlib import Path
from typing import Any

from invbench.analysis import ORACLE_FAILS, load_oracle_fails

Z95 = 1.959964


def outcomes(summary: dict[str, Any]) -> dict[str, bool]:
    """task -> passed, for one run summary."""
    return {t["task"]: bool(t.get("passed")) for t in summary.get("trials", []) if t.get("task")}


def harness_stats(runs: list[dict[str, bool]], tasks: list[str]) -> dict[str, Any]:
    """One harness's runs on ``tasks``: scores, per-task pass counts, and the run-to-run variance."""
    per_task = {}
    var = 0.0
    for t in tasks:
        seen = [r[t] for r in runs if t in r]
        n, k = len(seen), sum(seen)
        per_task[t] = (k, n)
        if n >= 2:
            p = k / n
            var += p * (1 - p) * n / (n - 1)
    scores = [sum(r.get(t, False) for t in tasks) for r in runs]
    pairs = list(itertools.combinations(range(len(runs)), 2))
    disagreements = [sum(1 for t in tasks if t in runs[i] and t in runs[j] and runs[i][t] != runs[j][t])
                     for i, j in pairs]
    n_runs = len(runs)
    mean = statistics.fmean(scores) if scores else 0.0
    se = math.sqrt(var / n_runs) if n_runs else float("nan")
    return {
        "runs": n_runs,
        "tasks": len(tasks),
        "scores": scores,
        "mean": round(mean, 3),
        "run_variance": round(var, 3),
        "run_sd": round(math.sqrt(var), 3),
        "mean_ci95": [round(mean - Z95 * se, 2), round(mean + Z95 * se, 2)],
        "disagree_per_run_pair": round(2 * var, 2),
        "disagree_counted": disagreements,
        "tasks_mixed": sorted(t for t, (k, n) in per_task.items() if 0 < k < n),
        "per_task": {t: f"{k}/{n}" for t, (k, n) in per_task.items()},
    }


def difference(a: dict[str, Any], b: dict[str, Any], runs_a: list[dict[str, bool]],
               runs_b: list[dict[str, bool]], tasks: list[str]) -> dict[str, Any]:
    """A's mean score minus B's, with its 95% interval on these tasks, and the wider task-sampling error."""
    diff = a["mean"] - b["mean"]
    se = math.sqrt(a["run_variance"] / a["runs"] + b["run_variance"] / b["runs"])

    def rate(runs: list[dict[str, bool]], t: str) -> float:
        seen = [r[t] for r in runs if t in r]
        return sum(seen) / len(seen) if seen else 0.0

    d = [rate(runs_a, t) - rate(runs_b, t) for t in tasks]
    task_se = statistics.stdev(d) * math.sqrt(len(d)) if len(d) > 1 else float("nan")
    return {
        "difference": round(diff, 3),
        "ci95": [round(diff - Z95 * se, 2), round(diff + Z95 * se, 2)],
        "se": round(se, 3),
        "separated": abs(diff) > Z95 * se,
        "task_sampling_se": round(task_se, 3),
        "tasks_apart": sorted(t for t, x in zip(tasks, d) if abs(x) >= 0.5),
    }


def analyse(harnesses: dict[str, list[dict[str, Any]]], drift: set[str]) -> dict[str, Any]:
    runs = {h: [outcomes(s) for s in sums] for h, sums in harnesses.items()}
    every = sorted(set.intersection(*(set().union(*rs) for rs in runs.values()))) if runs else []
    out: dict[str, Any] = {"tasks_all": len(every), "oracle_fails": sorted(drift & set(every)), "views": {}}
    for view, tasks in (("all", every), ("without_oracle_fails", [t for t in every if t not in drift])):
        stats = {h: harness_stats(rs, tasks) for h, rs in runs.items()}
        diffs = {f"{a} - {b}": difference(stats[a], stats[b], runs[a], runs[b], tasks)
                 for a, b in itertools.combinations(runs, 2)}
        out["views"][view] = {"tasks": len(tasks), "harnesses": stats, "differences": diffs}
    return out


def render(result: dict[str, Any]) -> str:
    lines = []
    for view, v in result["views"].items():
        title = "All tasks" if view == "all" else "Without the tasks whose oracle fails now"
        lines += [f"### {title} ({v['tasks']})", "",
                  "| Harness | Runs | Scores | Mean (95%) | One run varies by (SD) | Two runs disagree on |",
                  "|---|---|---|---|---|---|"]
        for h, s in v["harnesses"].items():
            lo, hi = s["mean_ci95"]
            lines.append(f"| {h} | {s['runs']} | {', '.join(map(str, s['scores']))} | {s['mean']:.1f} ({lo:.1f}-{hi:.1f}) "
                         f"| {s['run_sd']:.1f} tasks | {s['disagree_per_run_pair']:.1f} tasks "
                         f"(counted: {', '.join(map(str, s['disagree_counted'])) or '-'}) |")
        lines += ["", "| Difference | Mean | 95% on these tasks | Apart? | Task-sampling SE |", "|---|---|---|---|---|"]
        for name, d in v["differences"].items():
            lo, hi = d["ci95"]
            lines.append(f"| {name} | {d['difference']:+.1f} | {lo:+.1f} to {hi:+.1f} | {'yes' if d['separated'] else 'no'} "
                         f"| {d['task_sampling_se']:.1f} |")
        lines.append("")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("runs", nargs="+", metavar="HARNESS=RUN.json,RUN.json")
    parser.add_argument("--oracle-fails", type=Path, default=ORACLE_FAILS)
    parser.add_argument("--json", type=Path)
    args = parser.parse_args(argv)
    harnesses: dict[str, list[dict[str, Any]]] = {}
    for item in args.runs:
        name, _, files = item.partition("=")
        if not files:
            parser.error(f"expected HARNESS=RUN.json,RUN.json, got {item!r}")
        harnesses[name] = [json.loads(Path(f).read_text()) for f in files.split(",")]
    result = analyse(harnesses, set(load_oracle_fails(args.oracle_fails)))
    print(render(result))
    if args.json:
        args.json.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
