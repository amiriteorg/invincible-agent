#!/usr/bin/env python3
"""How many held-out tasks a SWE-bench Verified head-to-head needs, from one run's paired agreement rates.

    python3 -I bench/plans/swebv_power.py --ia-higher B --baseline-higher C --tied T [--gap G] [--power P] [--pool N]
    python3 -I bench/plans/swebv_power.py ... --check N --sims S     # the normal approximation against the real bootstrap

The inputs are a finished run's paired counts against one baseline (``claim_tests.heldout.<baseline>.
paired_task_counts`` in bench/h2h_report.py's JSON): the tasks IA passed and the baseline failed (B), the reverse (C),
and the rest (T). Only these counts are used, never a trial.

The model, one run a harness: per task, IA's clean pass minus the baseline's is +1, -1 or 0. A true gap of G (a rate,
0.08 for 8 points) keeps the run's discordance d = (B + C) / (B + C + T) and sets P(+1) - P(-1) = G.

The rule is bench/h2h_report.py's BEST test against that baseline: over n tasks, the paired bootstrap's 95% interval
of the summed differences has its lower bound above 0, and the summed difference exceeds 4 points of n. Its power is
the probability, over the tasks' outcomes, that both hold. The interval is taken by its normal approximation with a
continuity correction, (k+ - k-) - 0.5 - 1.96 * sqrt(k+ + k- - (k+ - k-)^2 / n) above 0 (the bootstrap's sums are whole
numbers), and the probability is summed exactly over the multinomial counts
(k+, k-), so there is no simulation noise. --check measures the approximation: it draws S samples at n tasks and
decides each both ways, the second with h2h_report's own bootstrap (10,000 replicates, its seed).
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import math
import random
import sys
from pathlib import Path

Z = 1.959963984540054   # the two-sided 95% normal quantile
BAR_RATE = 4.0 / 100.0   # h2h_report's SWE-bench bar: 4 points
REPORT = Path(__file__).resolve().parents[1] / "h2h_report.py"


def rates(ia_higher: int, baseline_higher: int, tied: int, gap: float | None) -> tuple[float, float]:
    """P(+1) and P(-1) per task: the run's own, or with its discordance kept and the gap set."""
    n = ia_higher + baseline_higher + tied
    if n <= 0 or min(ia_higher, baseline_higher, tied) < 0:
        raise ValueError("the counts must be non-negative and not all zero")
    p, q = ia_higher / n, baseline_higher / n
    if gap is None:
        return p, q
    d = p + q
    if not 0 <= gap <= d:
        raise ValueError(f"a gap of {gap} can't be had with the run's discordance {d:.4f}")
    return (d + gap) / 2, (d - gap) / 2


def passes(k_plus: int, k_minus: int, n: int) -> bool:
    """The BEST test on one sample's counts, its bootstrap interval by the normal approximation.

    h2h_report's lower bound is the 2.5% point (type 7) of 10,000 resampled sums, which are whole numbers, so it is
    above 0 when fewer than 2.5% of them are 0 or less: hence the continuity correction of half a task.
    """
    s = k_plus - k_minus
    var = k_plus + k_minus - s * s / n
    return s > BAR_RATE * n + 1e-12 and s - 0.5 - Z * math.sqrt(max(var, 0.0)) > 1e-12


def power(p: float, q: float, n: int) -> float:
    """P(BEST test passes) over n tasks, summed exactly over the multinomial (k+, k-)."""
    r = 1.0 - p - q
    lp, lq, lr = (math.log(x) if x > 0 else None for x in (p, q, r))
    lf = [0.0] * (n + 1)
    for i in range(2, n + 1):
        lf[i] = lf[i - 1] + math.log(i)
    total = 0.0
    sd_p, sd_q = math.sqrt(n * p * (1 - p)), math.sqrt(n * q * (1 - q))
    a_lo, a_hi = max(0, int(n * p - 10 * sd_p) - 1), min(n, int(n * p + 10 * sd_p) + 2)
    b_lo, b_hi = max(0, int(n * q - 10 * sd_q) - 1), min(n, int(n * q + 10 * sd_q) + 2)
    for a in range(a_lo, a_hi + 1):
        for b in range(b_lo, min(b_hi, n - a) + 1):
            if not passes(a, b, n):
                continue
            c = n - a - b
            terms = [(a, lp), (b, lq), (c, lr)]
            if any(k > 0 and lg is None for k, lg in terms):
                continue
            logpmf = lf[n] - lf[a] - lf[b] - lf[c] + sum(k * lg for k, lg in terms if k > 0)
            total += math.exp(logpmf)
    return min(total, 1.0)


def smallest_n(p: float, q: float, target: float, pool: int) -> int | None:
    """The smallest n of the pool whose power reaches the target, or None."""
    lo, hi = 30, pool
    if power(p, q, hi) < target:
        return None
    while lo < hi:   # power rises with n here (both conditions get easier), so bisect
        mid = (lo + hi) // 2
        if power(p, q, mid) >= target:
            hi = mid
        else:
            lo = mid + 1
    return lo


def check(p: float, q: float, n: int, sims: int, seed: int) -> dict:
    """Decide S simulated samples by the approximation and by h2h_report's own bootstrap; count the disagreements."""
    spec = importlib.util.spec_from_file_location("h2h_report", REPORT)
    assert spec and spec.loader
    h2h = importlib.util.module_from_spec(spec)
    sys.modules["h2h_report"] = h2h
    spec.loader.exec_module(h2h)
    rng = random.Random(seed)
    agree = real_only = approx_only = real_passes = 0
    for i in range(sims):
        diffs = [1.0 if u < p else (-1.0 if u < p + q else 0.0) for u in (rng.random() for _ in range(n))]
        k_plus, k_minus = diffs.count(1.0), diffs.count(-1.0)
        lo, _ = h2h.paired_bootstrap_tasks(diffs, n_boot=h2h.DEFAULT_BOOTSTRAP, seed=h2h._stable_seed(h2h.DEFAULT_SEED, "check", str(i)))
        real = lo > 1e-12 and sum(diffs) > BAR_RATE * n + 1e-12
        approx = passes(k_plus, k_minus, n)
        agree += real == approx
        real_only += real and not approx
        approx_only += approx and not real
        real_passes += real
    # real_passes / sims is a Monte Carlo estimate of the power with the real bootstrap, to set beside power().
    return {"n": n, "sims": sims, "agree": agree, "real_only": real_only, "approx_only": approx_only,
            "real_power": round(real_passes / sims, 4)}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--ia-higher", type=int, required=True)
    ap.add_argument("--baseline-higher", type=int, required=True)
    ap.add_argument("--tied", type=int, required=True)
    ap.add_argument("--gap", type=float, default=None, help="the true gap as a rate (0.08 for 8 points); the run's own if omitted")
    ap.add_argument("--power", type=float, default=0.8, help="the power wanted (default 0.8)")
    ap.add_argument("--pool", type=int, required=True, help="the tasks there are to draw from")
    ap.add_argument("--grid", type=int, nargs="*", default=[100, 150, 200, 250, 300, 350], help="n values to tabulate")
    ap.add_argument("--check", type=int, help="n at which to check the approximation against the real bootstrap")
    ap.add_argument("--sims", type=int, default=200)
    ap.add_argument("--seed", type=int, default=20261212)
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)
    try:
        p, q = rates(args.ia_higher, args.baseline_higher, args.tied, args.gap)
    except ValueError as exc:
        print(f"swebv_power: {exc}", file=sys.stderr)
        return 2
    grid = sorted({min(g, args.pool) for g in args.grid if g >= 30} | {args.pool})
    out = {
        "counts": {"ia_higher": args.ia_higher, "baseline_higher": args.baseline_higher, "tied": args.tied},
        "p_plus": round(p, 6), "p_minus": round(q, 6), "gap": round(p - q, 6), "discordance": round(p + q, 6),
        "power_by_n": {str(g): round(power(p, q, g), 4) for g in grid},
        "target": args.power, "pool": args.pool,
        "smallest_n": smallest_n(p, q, args.power, args.pool),
    }
    if args.check:
        out["check"] = check(p, q, args.check, args.sims, args.seed)
    if args.json:
        print(json.dumps(out, indent=1))
    else:
        print(f"per task: P(IA only) {p:.4f}, P(baseline only) {q:.4f}: gap {100 * (p - q):.1f} points, discordance {100 * (p + q):.1f}%")
        for g, pw in out["power_by_n"].items():
            print(f"  n {g:>4}: power {pw:.3f}")
        print(f"smallest n with power {args.power} (pool {args.pool}): {out['smallest_n']}")
        if args.check:
            c = out["check"]
            print(f"check at n {c['n']}: the approximation and h2h_report's bootstrap agree on {c['agree']} of {c['sims']} samples "
                  f"(real only {c['real_only']}, approximation only {c['approx_only']}); the real bootstrap's pass rate {c['real_power']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
