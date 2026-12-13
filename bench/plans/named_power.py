#!/usr/bin/env python3
"""The named-task A/B's rule (quality_rule.py named): its false-positive rate and power, exactly, from task base rates.

    python3 -I bench/plans/named_power.py --rates 0.4,0.4,0.6,0.8 --rounds 12 [--gain G] [--json]

The model: each task's trials in an arm are independent passes at the task's rate, one a round. Under the null both arms
have the base rates; a fix of +delta raises the mean rate by delta, each task by its share of the headroom (none past
1). The rule holds when the after arm's passes less the base arm's are at least G (quality_rule's NAMED_GAIN) and no
task's difference is below -NAMED_TASK_LOSS. The probability is summed exactly over each task's two binomials, so
there is no simulation noise. The cost condition is left out: at equal costs a trial, the cost per pass ratio is the
base's passes over the after's, under 1 whenever the passes condition holds, so leaving it out can only raise these
rates. Not modelled: a task's rate drifting between rounds (the rig's load), which the interleaving puts on both arms.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import sys
from math import comb
from pathlib import Path

_spec = importlib.util.spec_from_file_location("quality_rule", Path(__file__).resolve().parent / "quality_rule.py")
assert _spec and _spec.loader
quality_rule = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(quality_rule)

DELTAS = (0.1, 0.2, 0.3)


def binom(n: int, p: float) -> list[float]:
    return [comb(n, k) * p**k * (1 - p) ** (n - k) for k in range(n + 1)]


def convolve(a: dict[int, float], b: dict[int, float]) -> dict[int, float]:
    out: dict[int, float] = {}
    for d, x in a.items():
        for e, y in b.items():
            out[d + e] = out.get(d + e, 0.0) + x * y
    return out


def holds(base: list[float], after: list[float], rounds: int, gain: int, loss: int) -> float:
    """P(the rule holds): the summed difference at least gain, and no task's below -loss."""
    total = {0: 1.0}
    for b, a in zip(base, after, strict=True):
        task: dict[int, float] = {}
        for i, x in enumerate(binom(rounds, b)):
            for j, y in enumerate(binom(rounds, a)):
                if j - i >= -loss:
                    task[j - i] = task.get(j - i, 0.0) + x * y
        total = convolve(total, task)
    return sum(x for d, x in total.items() if d >= gain)


def lift(rates: list[float], delta: float) -> list[float] | None:
    """The rates with their mean raised by delta, each by its share of the headroom; None past what the headroom holds."""
    if delta > sum(1 - p for p in rates) / len(rates) + 1e-12:
        return None
    room = sum(1 - p for p in rates)
    return [min(1.0, p + delta * len(rates) * (1 - p) / room) for p in rates]


def table(rates: list[float], rounds: int, gain: int, loss: int) -> dict:
    power = {}
    for delta in DELTAS:
        after = lift(rates, delta)
        power[f"+{delta:.1f}"] = None if after is None else round(holds(rates, after, rounds, gain, loss), 3)
    return {
        "rates": rates,
        "rounds": rounds,
        "gain": gain,
        "task_loss": loss,
        "false_positive": round(holds(rates, rates, rounds, gain, loss), 3),
        "power": power,
    }


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="The named-task rule's false-positive rate and power.")
    parser.add_argument("--rates", required=True, help="each task's base pass rate, comma-separated")
    parser.add_argument("--rounds", type=int, required=True)
    parser.add_argument("--gain", type=int, default=quality_rule.NAMED_GAIN)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    try:
        rates = [float(r) for r in args.rates.split(",")]
    except ValueError:
        print("named_power: --rates takes numbers, comma-separated", file=sys.stderr)
        return 2
    if not rates or any(not 0 <= r <= 1 for r in rates) or args.rounds < 1:
        print("named_power: each rate is from 0 to 1, and --rounds at least 1", file=sys.stderr)
        return 2
    t = table(rates, args.rounds, args.gain, quality_rule.NAMED_TASK_LOSS)
    if args.json:
        print(json.dumps(t, indent=1))
    else:
        print(f"{len(rates)} tasks x {args.rounds} rounds an arm; D at least +{args.gain}, no task below -{t['task_loss']}")
        print(f"false positive (no true change): {t['false_positive']:.3f}")
        print("power: " + ", ".join(f"{k} {'n/a' if v is None else f'{v:.3f}'}" for k, v in t["power"].items()))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
