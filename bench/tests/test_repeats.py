"""Tests for invbench.repeats: scores over repeat runs, run-to-run variance, intervals."""

from __future__ import annotations

import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from invbench import repeats  # noqa: E402

TASKS = ["t1", "t2", "t3", "t4", "t5"]


def summary(passes: list[int]) -> dict:
    return {"trials": [{"task": t, "passed": bool(p)} for t, p in zip(TASKS, passes)]}


A = [summary([1, 1, 1, 0, 0]), summary([1, 1, 0, 0, 0]), summary([1, 1, 1, 0, 0])]
B = [summary([0, 0, 0, 0, 1])] * 3


class RepeatsTest(unittest.TestCase):
    def test_variance_disagreement_and_intervals(self):
        r = repeats.analyse({"a": A, "b": B}, drift={"t5"})
        v = r["views"]["all"]
        a, b = v["harnesses"]["a"], v["harnesses"]["b"]
        self.assertEqual((a["scores"], a["mean"], b["scores"], b["mean"]), ([3, 2, 3], 2.667, [1, 1, 1], 1.0))
        # t3 passed 2 of 3: p(1-p) n/(n-1) = 2/9 * 3/2 = 1/3; every other task is certain
        self.assertEqual((a["run_variance"], b["run_variance"]), (0.333, 0.0))
        self.assertEqual(a["tasks_mixed"], ["t3"])
        # two runs disagree on 2 x 1/3 tasks on average; counted pair by pair: (1,2) t3, (1,3) none, (2,3) t3
        self.assertEqual((a["disagree_per_run_pair"], a["disagree_counted"]), (0.67, [1, 0, 1]))
        self.assertEqual(a["mean_ci95"], [2.01, 3.32])          # 8/3 -+ 1.96 sqrt(1/9)
        d = v["differences"]["a - b"]
        self.assertEqual((d["difference"], d["ci95"], d["separated"]), (1.667, [1.01, 2.32], True))
        self.assertEqual(d["tasks_apart"], ["t1", "t2", "t3", "t5"])
        # without t5 (its oracle fails now): b scores nothing
        w = r["views"]["without_oracle_fails"]
        self.assertEqual((w["tasks"], w["harnesses"]["b"]["scores"]), (4, [0, 0, 0]))
        self.assertEqual(r["oracle_fails"], ["t5"])

    def test_a_tie_is_not_separated(self):
        r = repeats.analyse({"a": A, "c": [summary([1, 1, 0, 0, 0]), summary([1, 1, 1, 0, 0]), summary([1, 1, 1, 0, 0])]},
                            drift=set())
        self.assertFalse(r["views"]["all"]["differences"]["a - c"]["separated"])

    def test_command_line(self):
        with tempfile.TemporaryDirectory() as tmp:
            files = {}
            for name, runs in (("a", A), ("b", B)):
                paths = []
                for i, s in enumerate(runs):
                    p = Path(tmp) / f"{name}{i}.json"
                    p.write_text(json.dumps(s))
                    paths.append(str(p))
                files[name] = ",".join(paths)
            fails = Path(tmp) / "fails.json"
            fails.write_text(json.dumps({"tasks": {"t5": "drifted"}}))
            out = io.StringIO()
            with redirect_stdout(out):
                repeats.main([f"a={files['a']}", f"b={files['b']}", "--oracle-fails", str(fails),
                              "--json", str(Path(tmp) / "r.json")])
            self.assertIn("| a | 3 | 3, 2, 3 | 2.7 (2.0-3.3) | 0.6 tasks | 0.7 tasks (counted: 1, 0, 1) |", out.getvalue())
            self.assertIn("| a - b | +1.7 | +1.0 to +2.3 | yes |", out.getvalue())
            self.assertIn("Without the tasks whose oracle fails now (4)", out.getvalue())
            self.assertEqual(json.loads((Path(tmp) / "r.json").read_text())["tasks_all"], 5)


if __name__ == "__main__":
    unittest.main()
