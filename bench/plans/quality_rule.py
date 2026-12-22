#!/usr/bin/env python3
"""The rule for the next round's quality fixes (bench/plans/README.md), set before any of their runs. Each fix's A/B
has two steps: the traps first, then, only if they held, the 14 TB2 development tasks (bench/plans/dev14-ab.sh). Paired
by unit (a trap or a task), with effort-low's bootstrap, seed and resamples (bench/plans/effort_rule.py, unchanged).

    python3 -I bench/plans/quality_rule.py traps <results.json>          # deepseek-aa.sh's: arms "before" and "after"
    python3 -I bench/plans/quality_rule.py traps --gate <results.json>   # a fix to the done-gate's wording (below)
    python3 -I bench/plans/quality_rule.py tb2 <base job> <after job>    # two Harbor job folders
    python3 -I bench/plans/quality_rule.py named --base <job>... --after <job>...   # a named-task A/B's rounds

It prints the statistics, their bootstrap bounds and the verdict, and exits 0 when the step's rule holds, 1 when it
doesn't, 2 on bad input, and 3, no verdict, when the step measured too little to judge: a traps arm with no run that
reached the model (12 Dec 2026: every run refused at its first request, $0), or a TB2 trial whose agent never started
(12 Dec 2026: 33 of a step 2's 84 trials timed out in agent setup). Either way "doesn't hold" or "holds" would be a
false verdict; the trials it names are run again. It only reads, with the standard library alone, so it runs isolated
(-I) anywhere.

The rule, per step (its numbers are the constants below):
- **Step 1, the traps:** no fewer successes (D, after's successes less before's, is 0 or more), and R, after's total
  cost over before's, at most TRAPS_COST. The bootstrap's bounds are printed, not ruled on.
- **Step 1 for a change to the done-gate's wording (--gate):** the same, over the traps whose every run, in both arms,
  reached the gate (its counters' gate_rounds 1 or more); the others are named and left out. Elsewhere the arms send the
  model the same prompt, and their difference is chance (12 Dec 2026: the gate never fired in 8 of 18 traps, which
  decided #141's step 1). No such trap at all is no verdict.
- **Step 2, TB2:** D's bootstrap lower bound is at least -TB2_MARGIN (of 42), and the cost per pass, after's over
  before's, is at most TB2_COST_PER_PASS.
- **A named-task A/B (named):** a fix aimed at a few named tasks, run in interleaved rounds (dev14-ab.sh --tasks
  --rounds), one job folder per arm and round, pooled by task. D, after's passes less base's, is at least NAMED_GAIN; no
  task's D is below -NAMED_TASK_LOSS; and the cost per pass is at most TB2_COST_PER_PASS. Bounds printed, not ruled on.
- **The bootstrap:** effort_rule's: RESAMPLES resamples of the units, with replacement, a unit's two arms together,
  random.Random(SEED); the lower bound is the sorted resamples' value at index floor(QUANTILE * (n - 1)).

What counts is effort_rule's: a trap run succeeds when its record says so and costs its costUsd; a TB2 trial passes at a
reward of 1 or more, an error doesn't pass, and it costs IA's own cost_usd. A run with no cost counts $0, named. But a
TB2 trial whose agent never started, with no agent log (the adapter opens it as the agent starts; Harbor leaves none
when the container or the agent's setup fails), measured nothing: it voids the step (no verdict), never a failed $0
trial. One whose agent started and then failed still counts as failed.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import random
import sys
from pathlib import Path
from typing import Any

_spec = importlib.util.spec_from_file_location("effort_rule", Path(__file__).resolve().parent / "effort_rule.py")
assert _spec and _spec.loader
effort_rule = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(effort_rule)

SEED = effort_rule.SEED            # 20261210
RESAMPLES = effort_rule.RESAMPLES  # 10,000
QUANTILE = effort_rule.QUANTILE    # 0.10: one-sided 90% bounds
TRAPS_COST = 1.10                  # step 1: R at most this, and no fewer successes
TB2_MARGIN = 2                     # step 2: D's lower bound at least -2 (of 42)
TB2_COST_PER_PASS = 1.10           # step 2: cost per pass at most 1.10 x the base's
NAMED_GAIN = 7                     # named: D at least +7 (of 48: 4 tasks x 12 rounds; named_power.py)
NAMED_TASK_LOSS = 2                # named: no task's D below -2

Runs = dict[str, dict[str, list[tuple[bool, float]]]]

NO_VERDICT = 3
# A run that ended so had a reply from the model.
REPLY_STATUSES = {"done", "max_turns", "refusal", "max_budget"}


class NoVerdict(Exception):
    """The step measured too little to judge: an arm's runs never reached the model, or trials never started."""


def reached_model(record: dict[str, Any]) -> bool:
    """A trap run reached the model when it succeeded, cost something, made a tool call, or ended as only a reply ends one."""
    cost, calls = record.get("costUsd"), record.get("toolCalls")
    return (
        record.get("success") is True
        or (isinstance(cost, (int, float)) and cost > 0)
        or (isinstance(calls, int) and calls > 0)
        or record.get("status") in REPLY_STATUSES
    )


def check_traps_reached(path: Path, arms: tuple[str, ...]) -> None:
    """Raises NoVerdict for the first arm with no run that reached the model."""
    records = json.loads(path.read_text(encoding="utf-8")).get("records") or []
    for arm in arms:
        if not any(reached_model(r) for r in records if r.get("arm") == arm):
            raise NoVerdict(f"no run in the {arm} arm reached the model, so the batch measured nothing: fix what stopped it and run it again")


def reached_gate(record: dict[str, Any]) -> bool:
    """A trap run reached the done-gate when its final counters show a gate round; a run without counters didn't."""
    rounds = (record.get("counters") or {}).get("gate_rounds")
    return isinstance(rounds, int) and rounds >= 1


def gate_screen(path: Path, arms: tuple[str, ...]) -> tuple[list[str], dict[str, str]]:
    """The traps whose every run, in each arm, reached the gate; and, for each other trap, how many did."""
    reached: dict[str, dict[str, list[bool]]] = {}
    for record in json.loads(path.read_text(encoding="utf-8")).get("records") or []:
        per_arm = reached.setdefault(str(record.get("trap")), {arm: [] for arm in arms})
        if record.get("arm") in per_arm:
            per_arm[str(record.get("arm"))].append(reached_gate(record))
    counted, excluded = [], {}
    for trap, per_arm in sorted(reached.items()):
        if all(runs and all(runs) for runs in per_arm.values()):
            counted.append(trap)
        else:
            excluded[trap] = ", ".join(f"{arm} {sum(runs)}/{len(runs)}" for arm, runs in per_arm.items()) + " runs reached the gate"
    if not counted:
        raise NoVerdict("no trap's runs all reached the gate in both arms, so the screen measured nothing")
    return counted, excluded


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
            f"{n} trial{'s' if n != 1 else ''} never started (no agent log), so the step measured too little: "
            f"{', '.join(unstarted)}. Run them again; until then the step is void"
        )


def per_pass(runs: Runs, arm: str) -> float:
    """An arm's cost per success: inf with none."""
    succ = sum(ok for arms in runs.values() for ok, _ in arms[arm])
    cost = sum(c for arms in runs.values() for _, c in arms[arm])
    return cost / succ if succ else float("inf")


def named_runs(base: list[Path], after: list[Path]) -> tuple[Runs, list[str]]:
    """The rounds' job folders, base and after paired by round, pooled by task."""
    if len(base) != len(after):
        raise ValueError(f"{len(base)} base job folders and {len(after)} after: each round runs both arms")
    runs: Runs = {}
    unpriced: list[str] = []
    for b, a in zip(base, after):
        one, missing = effort_rule.tb2_runs(b, a)
        for task, arms in one.items():
            pooled = runs.setdefault(task, {"base": [], "after": []})
            pooled["base"] += arms.get("base", [])
            pooled["after"] += arms.get("low", [])
        unpriced += [u.replace("low ", f"after {a.name}/", 1).replace("base ", f"base {b.name}/", 1) for u in missing]
    return runs, unpriced


def task_d(runs: Runs, before: str, after: str) -> dict[str, int]:
    """Each unit's D on its own."""
    return {n: effort_rule.statistics({n: runs[n]}, before, after)[0] for n in sorted(runs)}


def decide(runs: Runs, step: str, before: str, after: str, resamples: int = RESAMPLES, seed: int = SEED, gain: int = NAMED_GAIN) -> dict[str, Any]:
    """The step's numbers and verdict."""
    names = sorted(runs)
    if not names:
        raise ValueError("no units")
    for name in names:
        for arm in (before, after):
            if not runs[name].get(arm):
                raise ValueError(f"unit {name} has no runs in the {arm} arm: the arms must be paired")
    d, r = effort_rule.statistics(runs, before, after)
    rng = random.Random(seed)
    ds: list[float] = []
    rs: list[float] = []
    for _ in range(resamples):
        sample = {f"{i}": runs[rng.choice(names)] for i in range(len(names))}
        sd, sr = effort_rule.statistics(sample, before, after)
        ds.append(sd)
        rs.append(sr)
    d_lower = effort_rule.rank(ds, QUANTILE)
    r_upper = effort_rule.rank(rs, 1 - QUANTILE)
    pb, pa = per_pass(runs, before), per_pass(runs, after)
    cpp = pa / pb if pb not in (0.0, float("inf")) else (0.0 if pa != float("inf") else float("inf"))
    if step == "traps":
        cost_ok, succ_ok = r <= TRAPS_COST, d >= 0
    elif step == "tb2":
        cost_ok, succ_ok = cpp <= TB2_COST_PER_PASS, d_lower >= -TB2_MARGIN
    elif step == "named":
        cost_ok = cpp <= TB2_COST_PER_PASS
        succ_ok = d >= gain and all(task_d >= -NAMED_TASK_LOSS for task_d in task_d(runs, before, after).values())
    else:
        raise ValueError(f"no such step: {step}")
    return {
        "step": step,
        "units": len(names),
        "runs": {arm: sum(len(runs[n][arm]) for n in names) for arm in (before, after)},
        "successes": {arm: sum(ok for n in names for ok, _ in runs[n][arm]) for arm in (before, after)},
        "cost_usd": {arm: round(sum(c for n in names for _, c in runs[n][arm]), 6) for arm in (before, after)},
        "D": d,
        "D_lower": d_lower,
        "R": round(r, 4),
        "R_upper": round(r_upper, 4),
        "cost_per_pass_ratio": round(cpp, 4) if cpp != float("inf") else None,
        "resamples": resamples,
        "seed": seed,
        "quantile": QUANTILE,
        "cost_ok": cost_ok,
        "successes_ok": succ_ok,
        "holds": cost_ok and succ_ok,
        **({"task_D": task_d(runs, before, after), "gain": gain} if step == "named" else {}),
    }



def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="The next round's quality fixes: their A/B's rule, by step.")
    sub = parser.add_subparsers(dest="step", required=True)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--json", action="store_true", help="print JSON")
    traps = sub.add_parser("traps", parents=[common], help="step 1: deepseek-aa.sh's results.json, arms before and after")
    traps.add_argument("results", type=Path)
    traps.add_argument("--gate", action="store_true",
                       help="a fix to the done-gate's wording: count only traps whose every run, in both arms, reached the gate")
    tb2 = sub.add_parser("tb2", parents=[common], help="step 2: the base arm's job folder and the after arm's")
    tb2.add_argument("base", type=Path)
    tb2.add_argument("after", type=Path)
    named = sub.add_parser("named", parents=[common], help="a named-task A/B: each arm's job folders, one a round, in round order")
    named.add_argument("--base", type=Path, nargs="+", required=True)
    named.add_argument("--after", type=Path, nargs="+", required=True)
    named.add_argument("--gain", type=int, default=NAMED_GAIN,
                       help="the bar for D, when the plan's own section in bench/plans/README.md fixes one (named_power.py) before any run")
    args = parser.parse_args(argv)
    screen: dict[str, Any] | None = None
    try:
        if args.step == "traps":
            check_traps_reached(args.results, ("before", "after"))
            runs, unpriced = effort_rule.traps_runs(args.results)
            if args.gate:
                counted, excluded = gate_screen(args.results, ("before", "after"))
                runs = {trap: arms for trap, arms in runs.items() if trap in counted}
                unpriced = [u for u in unpriced if u.split(" ", 1)[0] in counted]
                screen = {"counted": counted, "excluded": excluded}
            verdict = decide(runs, "traps", "before", "after")
        elif args.step == "named":
            for job in (*args.base, *args.after):
                if not job.is_dir():
                    raise ValueError(f"{job} is not a folder")
            check_tb2_started({f"{arm} {job.name}": job for arm, jobs in (("base", args.base), ("after", args.after)) for job in jobs})
            runs, unpriced = named_runs(args.base, args.after)
            if args.gain < 1:
                raise ValueError(f"--gain {args.gain}: the bar for D is at least 1")
            verdict = decide(runs, "named", "base", "after", gain=args.gain)
        else:
            for job in (args.base, args.after):
                if not job.is_dir():
                    raise ValueError(f"{job} is not a folder")
            check_tb2_started({"base": args.base, "after": args.after})
            low_named, unpriced = effort_rule.tb2_runs(args.base, args.after)
            runs = {u: {"base": arms.get("base", []), "after": arms.get("low", [])} for u, arms in low_named.items()}
            unpriced = [u.replace("low ", "after ", 1) for u in unpriced]
            verdict = decide(runs, "tb2", "base", "after")
    except NoVerdict as e:
        print(f"quality_rule: no verdict: {e}", file=sys.stderr)
        return NO_VERDICT
    except (OSError, ValueError) as e:
        print(f"quality_rule: {e}", file=sys.stderr)
        return 2
    verdict["unpriced"] = unpriced
    if screen is not None:
        verdict["gate_screen"] = screen
    if args.json:
        print(json.dumps(verdict, indent=1))
    else:
        v = verdict
        arms = list(v["runs"])
        if screen is not None:
            out = ", ".join(f"{trap} ({why})" for trap, why in screen["excluded"].items()) or "none"
            print(f"gate screen: {len(screen['counted'])} traps counted; excluded: {out}")
        print(f"{v['step']}: {v['units']} units; " + ", ".join(f"{a} {v['successes'][a]}/{v['runs'][a]} at ${v['cost_usd'][a]:.4f}" for a in arms))
        print(f"successes D = {v['D']:+d} (lower bound {v['D_lower']:+.0f}); cost R = {v['R']} (upper bound {v['R_upper']}); cost per pass ratio {v['cost_per_pass_ratio']}")
        if v["step"] == "traps":
            print(f"step 1: no fewer successes ({'yes' if v['successes_ok'] else 'no'}), R at most {TRAPS_COST} ({'yes' if v['cost_ok'] else 'no'})")
        elif v["step"] == "named":
            print("per task D: " + ", ".join(f"{t} {d:+d}" for t, d in v["task_D"].items()))
            print(f"named: D at least +{v['gain']} ({'yes' if v['D'] >= v['gain'] else 'no'}), no task below -{NAMED_TASK_LOSS} "
                  f"({'yes' if min(v['task_D'].values()) >= -NAMED_TASK_LOSS else 'no'}), cost per pass at most {TB2_COST_PER_PASS}x ({'yes' if v['cost_ok'] else 'no'})")
        else:
            print(f"step 2: D's lower bound at least -{TB2_MARGIN} ({'yes' if v['successes_ok'] else 'no'}), cost per pass at most {TB2_COST_PER_PASS}x ({'yes' if v['cost_ok'] else 'no'})")
        print(f"bootstrap: {v['resamples']} paired resamples of the units, seed {v['seed']}, one-sided {1 - v['quantile']:.0%} bounds")
        if unpriced:
            print(f"unpriced (counted at $0): {', '.join(unpriced)}")
        print("the rule holds" if v["holds"] else "the rule doesn't hold")
    return 0 if verdict["holds"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
