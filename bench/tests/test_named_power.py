"""bench/plans/named_power.py: the named-task rule's false-positive rate and power, summed exactly."""

from __future__ import annotations

import importlib.util
import itertools
import json
import subprocess
import sys
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "plans" / "named_power.py"
_spec = importlib.util.spec_from_file_location("named_power", SCRIPT)
assert _spec and _spec.loader
power = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(power)


class NamedPowerTest(unittest.TestCase):
    def test_the_exact_sum_is_the_brute_force_enumeration(self):
        base, after, rounds, gain, loss = [0.3, 0.7], [0.5, 0.8], 3, 2, 1
        brute = 0.0
        for outcome in itertools.product((0, 1), repeat=2 * 2 * rounds):
            p, per_task = 1.0, []
            for t in range(2):
                b = outcome[t * 2 * rounds: t * 2 * rounds + rounds]
                a = outcome[t * 2 * rounds + rounds: (t + 1) * 2 * rounds]
                for x in b:
                    p *= base[t] if x else 1 - base[t]
                for x in a:
                    p *= after[t] if x else 1 - after[t]
                per_task.append(sum(a) - sum(b))
            if sum(per_task) >= gain and min(per_task) >= -loss:
                brute += p
        self.assertAlmostEqual(power.holds(base, after, rounds, gain, loss), brute, places=12)

    def test_the_pre_registered_rule_keeps_a_null_fix_under_one_in_ten(self):
        # README: 12 rounds, D at least +7, at gate-numbers' smoothed rates.
        t = power.table([0.4, 0.4, 0.6, 0.8], 12, power.quality_rule.NAMED_GAIN, power.quality_rule.NAMED_TASK_LOSS)
        self.assertEqual((t["gain"], t["false_positive"], t["power"]["+0.2"]), (7, 0.075, 0.746))
        # The first draft's 8 rounds and +4 didn't: about one null fix in six.
        self.assertEqual(power.table([0.4, 0.4, 0.6, 0.8], 8, 4, 2)["false_positive"], 0.169)

    def test_a_lift_keeps_every_rate_within_1_or_is_refused(self):
        self.assertEqual(power.lift([0.5, 1.0], 0.2), [0.9, 1.0])
        self.assertIsNone(power.lift([0.75, 1.0], 0.2))

    def test_json_out_and_a_refusal(self):
        cmd = [sys.executable, "-I", str(SCRIPT)]
        out = subprocess.run([*cmd, "--rates", "0.4,0.4,0.6,0.8", "--rounds", "12", "--json"], capture_output=True, text=True, timeout=120)
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(json.loads(out.stdout)["false_positive"], 0.075)
        bad = subprocess.run([*cmd, "--rates", "0.4,1.2", "--rounds", "12"], capture_output=True, text=True, timeout=120)
        self.assertEqual(bad.returncode, 2)


if __name__ == "__main__":
    unittest.main()
