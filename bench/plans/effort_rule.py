#!/usr/bin/env python3
"""The effort-low plan's rule (bench/plans/README.md), set before either step runs. Paired by unit, a trap or a task:
the low arm must cost less, and its successes must not be worse beyond a margin, by a bootstrap over the units with a
fixed seed.

    python3 -I bench/plans/effort_rule.py traps <results.json>          # deepseek-aa.sh's: arms "before" and "after"
    python3 -I bench/plans/effort_rule.py tb2 <base job> <low job>      # two Harbor job folders

It prints the statistics, their bootstrap bounds and the verdict, and exits 0 when the rule holds (step 1: go on to
step 2; step 2: make low DeepSeek's setting), 1 when it doesn't, 2 on bad input, and 3, no verdict, when step 2
measured too little to judge: a TB2 trial whose agent never started (13 Dec 2026, as quality_rule.py's since 12 Dec).
"Holds" or "doesn't hold" would then be a false verdict; the trials it names are run again. It only reads, with the
standard library alone, so it runs isolated (-I) anywhere.

The rule, per step (its numbers are the constants below):
- **Cost down:** R, the after arm's total cost over the before arm's, is at most the step's cost_point, and, where the
  step sets cost_upper, the bootstrap's upper bound of R is below it.
- **Successes not worse beyond the margin:** D, the after arm's successes less the before arm's, has a bootstrap lower
  bound of at least minus the step's margin.
- **The bootstrap:** RESAMPLES resamples of the units, with replacement, each unit's two arms taken together (paired);
  random.Random(SEED). The bounds are one-sided at 1 - QUANTILE: of the sorted resamples, the lower bound is the value
  at index floor(QUANTILE * (n - 1)) and the upper bound the value at index floor((1 - QUANTILE) * (n - 1)).

What counts:
- **traps:** a run succeeds when its record's `success` is true. Its cost is its `costUsd`. A run with none (IA wrote
  no cost) costs 0 and is named.
- **tb2:** a trial passes when its reward is 1 or more, and an error (no reward) doesn't pass. Its cost is IA's own
  `cost_usd`: from its final event, else its usage events summed, else 0, named. The unit is the task, from the trial
  folder's name. But a trial whose agent never started, with no agent log (the adapter opens it as the agent starts;
  Harbor leaves none when the container or the agent's setup fails), measured nothing: it voids step 2 (no verdict),
  never a failed $0 trial. One whose agent started and then failed still counts as failed.
"""

from __future__ import annotations

import argparse
import json
import random
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any, Iterator

SEED = 20261210
RESAMPLES = 10_000
QUANTILE = 0.10  # one-sided 90% bounds
# Step 1, the traps A/B, screens: it goes on unless the traps show no saving or a loss past the margin.
# Step 2, the TB2 development arm, decides: cost down, shown by the bound, and passes not worse past the margin.
RULES: dict[str, dict[str, float | None]] = {
    "traps": {"cost_point": 0.90, "cost_upper": None, "margin": 3},
    "tb2": {"cost_point": 0.85, "cost_upper": 1.0, "margin": 2},
}

Runs = dict[str, dict[str, list[tuple[bool, float]]]]  # unit -> arm -> [(success, cost)]

NO_VERDICT = 3


class NoVerdict(Exception):
    """Step 2 measured too little to judge: trials never started."""


def rank(values: list[float], q: float) -> float:
    """The value at rank floor(q * (n - 1)) of the sorted values."""
    ordered = sorted(values)
    return ordered[int(q * (len(ordered) - 1))]


def statistics(units: Runs, before: str, after: str) -> tuple[int, float]:
    """D (after's successes less before's) and R (after's cost over before's), over the given units."""
    succ = {before: 0, after: 0}
    cost = {before: 0.0, after: 0.0}
    for arms in units.values():
        for arm in (before, after):
            for ok, c in arms.get(arm, []):
                succ[arm] += 1 if ok else 0
                cost[arm] += c
    ratio = cost[after] / cost[before] if cost[before] > 0 else float("inf")
    return succ[after] - succ[before], ratio


def decide(runs: Runs, step: str, before: str, after: str, resamples: int = RESAMPLES, seed: int = SEED) -> dict[str, Any]:
    """The rule's numbers and verdict for one step's runs."""
    names = sorted(runs)
    if not names:
        raise ValueError("no units")
    for name in names:
        for arm in (before, after):
            if not runs[name].get(arm):
                raise ValueError(f"unit {name} has no runs in the {arm} arm: the arms must be paired")
    d, r = statistics(runs, before, after)
    rng = random.Random(seed)
    ds: list[float] = []
    rs: list[float] = []
    for _ in range(resamples):
        sample: Runs = {}
        for i in range(len(names)):
            sample[f"{i}"] = runs[rng.choice(names)]
        sd, sr = statistics(sample, before, after)
        ds.append(sd)
        rs.append(sr)
    d_lower = rank(ds, QUANTILE)
    r_upper = rank(rs, 1 - QUANTILE)
    rule = RULES[step]
    margin = rule["margin"]
    cost_down = r <= rule["cost_point"] and (rule["cost_upper"] is None or r_upper < rule["cost_upper"])
    not_worse = d_lower >= -margin
    return {
        "step": step,
        "units": len(names),
        "runs": {arm: sum(len(runs[n][arm]) for n in names) for arm in (before, after)},
        "successes": {arm: sum(ok for n in names for ok, _ in runs[n][arm]) for arm in (before, after)},
        "cost_usd": {arm: round(sum(c for n in names for _, c in runs[n][arm]), 6) for arm in (before, after)},
        "D": d,
        "D_lower": d_lower,
        "margin": margin,
        "R": round(r, 4),
        "R_upper": round(r_upper, 4),
        "cost_point": rule["cost_point"],
        "cost_upper": rule["cost_upper"],
        "resamples": resamples,
        "seed": seed,
        "quantile": QUANTILE,
        "cost_down": cost_down,
        "not_worse": not_worse,
        "holds": cost_down and not_worse,
    }


def traps_runs(path: Path) -> tuple[Runs, list[str]]:
    data = json.loads(path.read_text(encoding="utf-8"))
    runs: Runs = defaultdict(lambda: defaultdict(list))
    unpriced: list[str] = []
    for rec in data.get("records") or []:
        cost = rec.get("costUsd")
        if not isinstance(cost, (int, float)):
            unpriced.append(f"{rec.get('trap')} {rec.get('arm')} run {rec.get('rep')}")
            cost = 0.0
        runs[str(rec.get("trap"))][str(rec.get("arm"))].append((rec.get("success") is True, float(cost)))
    return {k: dict(v) for k, v in runs.items()}, unpriced


def json_lines(path: Path) -> Iterator[dict[str, Any]]:
    if not path.is_file():
        return
    with path.open(encoding="utf-8", errors="replace") as fh:
        for line in fh:
            line = line.strip()
            if line.startswith("{"):
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(obj, dict):
                    yield obj


def trial_cost(trial: Path) -> float | None:
    """IA's own cost_usd: its final event's, else its usage events summed; None with no cost at all."""
    total, seen = 0.0, False
    for e in json_lines(trial / "agent" / "invincible-agent.jsonl"):
        if e.get("type") == "final" and isinstance(e.get("cost_usd"), (int, float)):
            return float(e["cost_usd"])
        if e.get("type") == "usage" and isinstance(e.get("cost_usd"), (int, float)):
            total += float(e["cost_usd"])
            seen = True
    return total if seen else None


AGENT_LOG = Path("agent") / "invincible-agent.jsonl"


def never_started(job: Path) -> list[str]:
    """A Harbor job's trials whose agent never started (no agent log), each with the exception Harbor recorded."""
    out = []
    for trial in sorted(p for p in job.iterdir() if p.is_dir()):
        if (trial / AGENT_LOG).is_file():
            continue
        try:
            result = json.loads((trial / "result.json").read_text(encoding="utf-8"))
            exception = (result.get("exception_info") or {}).get("exception_type")
        except (OSError, ValueError, AttributeError):
            exception = None
        out.append(f"{trial.name} ({exception or 'no exception recorded'})")
    return out


def check_tb2_started(jobs: dict[str, Path]) -> None:
    """Raises NoVerdict naming every trial, of any arm, whose agent never started."""
    unstarted = [f"{arm} {trial}" for arm, job in jobs.items() for trial in never_started(job)]
    if unstarted:
        n = len(unstarted)
        raise NoVerdict(
            f"{n} trial{'s' if n != 1 else ''} never started (no agent log), so step 2 measured too little: "
            f"{', '.join(unstarted)}. Run them again; until then step 2 has no verdict"
        )


def tb2_runs(base: Path, low: Path) -> tuple[Runs, list[str]]:
    runs: Runs = defaultdict(lambda: defaultdict(list))
    unpriced: list[str] = []
    for arm, job in (("base", base), ("low", low)):
        for trial in sorted(p for p in job.iterdir() if p.is_dir()):
            try:
                result = json.loads((trial / "result.json").read_text(encoding="utf-8"))
            except (OSError, ValueError):
                result = {}
            reward = ((result.get("verifier_result") or {}).get("rewards") or {}).get("reward")
            passed = isinstance(reward, (int, float)) and reward >= 1
            cost = trial_cost(trial)
            if cost is None:
                unpriced.append(f"{arm} {trial.name}")
                cost = 0.0
            runs[trial.name.split("__")[0]][arm].append((passed, cost))
    return {k: dict(v) for k, v in runs.items()}, unpriced


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="The effort-low plan's rule: cost down, successes not worse beyond a margin, by a paired bootstrap.")
    sub = parser.add_subparsers(dest="step", required=True)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--json", action="store_true", help="print JSON")
    traps = sub.add_parser("traps", parents=[common], help="step 1: deepseek-aa.sh's results.json, arms before and after")
    traps.add_argument("results", type=Path)
    tb2 = sub.add_parser("tb2", parents=[common], help="step 2: the base arm's job folder and the low arm's")
    tb2.add_argument("base", type=Path)
    tb2.add_argument("low", type=Path)
    args = parser.parse_args(argv)
    try:
        if args.step == "traps":
            runs, unpriced = traps_runs(args.results)
            verdict = decide(runs, "traps", "before", "after")
        else:
            for job in (args.base, args.low):
                if not job.is_dir():
                    raise ValueError(f"{job} is not a folder")
            check_tb2_started({"base": args.base, "low": args.low})
            runs, unpriced = tb2_runs(args.base, args.low)
            verdict = decide(runs, "tb2", "base", "low")
    except NoVerdict as e:
        print(f"effort_rule: no verdict: {e}", file=sys.stderr)
        return NO_VERDICT
    except (OSError, ValueError) as e:
        print(f"effort_rule: {e}", file=sys.stderr)
        return 2
    verdict["unpriced"] = unpriced
    if args.json:
        print(json.dumps(verdict, indent=1))
    else:
        v = verdict
        arms = list(v["runs"])
        print(f"{v['step']}: {v['units']} units; " + ", ".join(f"{a} {v['successes'][a]}/{v['runs'][a]} at ${v['cost_usd'][a]:.4f}" for a in arms))
        bound = f", upper bound {v['R_upper']} (below {v['cost_upper']})" if v["cost_upper"] is not None else f" (upper bound {v['R_upper']})"
        print(f"cost ratio R = {v['R']} (at most {v['cost_point']}){bound}: {'down' if v['cost_down'] else 'not shown down'}")
        print(f"successes D = {v['D']:+d}, lower bound {v['D_lower']:+.0f} (at least -{v['margin']:.0f}): {'not worse' if v['not_worse'] else 'may be worse'}")
        print(f"bootstrap: {v['resamples']} paired resamples of the units, seed {v['seed']}, one-sided {1 - v['quantile']:.0%} bounds")
        if unpriced:
            print(f"unpriced (counted at $0): {', '.join(unpriced)}")
        print("the rule holds" if v["holds"] else "the rule doesn't hold")
    return 0 if verdict["holds"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
