"""bench/plans/swebv_power.py: the sample size a SWE-bench Verified head-to-head needs, from one run's agreement rates.

Its rates and the gaps it refuses; the BEST test on one sample's counts, at its edges; the power summed exactly
(against a brute-force enumeration on a small n); a test with no true gap passing at about the interval's 2.5%; power
rising with n; and the smallest n found by bisection being the one a linear scan finds.
"""

from __future__ import annotations

import importlib.util
import itertools
import math
import subprocess
import sys
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "plans" / "swebv_power.py"
_spec = importlib.util.spec_from_file_location("swebv_power", SCRIPT)
assert _spec and _spec.loader
power_mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(power_mod)


class RatesTest(unittest.TestCase):
    def test_the_runs_own_rates_or_a_gap_at_its_discordance(self):
        self.assertEqual(power_mod.rates(17, 9, 74, None), (0.17, 0.09))
        p, q = power_mod.rates(17, 9, 74, 0.10)
        self.assertAlmostEqual(p + q, 0.26)
        self.assertAlmostEqual(p - q, 0.10)

    def test_a_gap_the_discordance_cant_hold_is_refused(self):
        with self.assertRaisesRegex(ValueError, "can't be had"):
            power_mod.rates(17, 9, 74, 0.30)
        with self.assertRaisesRegex(ValueError, "non-negative"):
            power_mod.rates(-1, 9, 74, None)


class PassesTest(unittest.TestCase):
    def test_both_conditions_of_the_best_rule(self):
        # 100 tasks: +8 with 26 discordant: interval about [-2, +18], lower bound under 0.
        self.assertFalse(power_mod.passes(17, 9, 100))
        # +12 with 20 discordant: lower bound about +4.5 > 0, and 12 > 4.
        self.assertTrue(power_mod.passes(16, 4, 100))
        # Lower bound above 0 but no more than the 4-point bar: 4 of 100, all discordant one way.
        self.assertFalse(power_mod.passes(4, 0, 100))
        self.assertTrue(power_mod.passes(5, 0, 100))


class PowerTest(unittest.TestCase):
    def test_the_exact_sum_is_the_brute_force_enumeration(self):
        n, p, q = 40, 0.3, 0.1
        brute = 0.0
        for a, b in itertools.product(range(n + 1), repeat=2):
            if a + b <= n and power_mod.passes(a, b, n):
                c = n - a - b
                brute += math.comb(n, a) * math.comb(n - a, b) * p**a * q**b * (1 - p - q) ** c
        self.assertAlmostEqual(power_mod.power(p, q, n), brute, places=9)

    def test_no_true_gap_passes_at_about_the_intervals_two_and_a_half_percent(self):
        for n in (100, 300):
            self.assertLess(power_mod.power(0.13, 0.13, n), 0.035)

    def test_power_rises_with_n(self):
        values = [power_mod.power(0.17, 0.09, n) for n in range(100, 380, 20)]
        self.assertEqual(values, sorted(values))
        self.assertGreater(values[-1], 0.8)

    def test_the_bisection_finds_the_linear_scans_n(self):
        target = 0.8
        linear = next(n for n in range(30, 380) if power_mod.power(0.17, 0.09, n) >= target)
        self.assertEqual(power_mod.smallest_n(0.17, 0.09, target, 379), linear)
        self.assertIsNone(power_mod.smallest_n(0.13, 0.13, target, 379))


class CommandLineTest(unittest.TestCase):
    def test_json_out_and_a_refusal(self):
        import json

        ok = subprocess.run([sys.executable, "-I", str(SCRIPT), "--ia-higher", "17", "--baseline-higher", "9", "--tied", "74",
                             "--pool", "379", "--json"], capture_output=True, text=True, timeout=120)
        self.assertEqual(ok.returncode, 0, ok.stderr)
        out = json.loads(ok.stdout)
        self.assertEqual((out["gap"], out["discordance"]), (0.08, 0.26))
        self.assertEqual(out["smallest_n"], power_mod.smallest_n(0.17, 0.09, 0.8, 379))
        bad = subprocess.run([sys.executable, "-I", str(SCRIPT), "--ia-higher", "17", "--baseline-higher", "9", "--tied", "74",
                              "--pool", "379", "--gap", "0.5"], capture_output=True, text=True, timeout=120)
        self.assertEqual(bad.returncode, 2)
        self.assertIn("can't be had", bad.stderr)


if __name__ == "__main__":
    unittest.main()
