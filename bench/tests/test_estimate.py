"""Tests for invbench.estimate: projecting a full Terminal-Bench 2.0 run from smoke trials."""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from invbench import estimate, summarize  # noqa: E402

PRICES = Path(__file__).resolve().parents[1] / "prices.json"


class EstimateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.tasks = Path(self.tmp.name)
        names = [l.strip() for l in estimate.ORDER_FILE.read_text().splitlines()
                 if l.strip() and not l.startswith("#")]
        for i, name in enumerate(names):
            d = self.tasks / f"digest{i}" / name
            d.mkdir(parents=True)
            (d / "task.toml").write_text('[agent]\ntimeout_sec = 900.0\n')
        self.names = names

    def tearDown(self):
        self.tmp.cleanup()

    def test_projection(self):
        timeouts = estimate.task_timeouts(self.tasks)
        self.assertEqual(len(timeouts), 89)
        summary = {
            "job_name": "j", "harness": "h", "model": "deepseek/deepseek-flash",
            "tasks": {"passed": 1, "n": 2},
            "trials": [
                {"task": self.names[0], "agent_sec": 450.0, "trial_sec": 500.0,
                 "n_input_tokens": 600_000, "n_cache_tokens": 300_000, "n_output_tokens": 60_000},
                {"task": self.names[1], "agent_sec": 900.0, "trial_sec": 1000.0,
                 "n_input_tokens": 400_000, "n_cache_tokens": 200_000, "n_output_tokens": 40_000},
            ],
        }
        r = estimate.project(summary, timeouts, summarize.PriceBook.load(PRICES), concurrency=4)
        self.assertEqual(r["mean_timeout_fraction"], 0.75)
        self.assertEqual(r["agent_hours"], round(0.75 * 89 * 900 / 3600, 1))     # 16.7 h
        self.assertEqual(r["wall_hours"], round((0.75 * 89 * 900 + 75 * 89) / 4 / 3600, 1))
        self.assertEqual(r["wall_hours_ceiling"], round((89 * 900 + 75 * 89) / 4 / 3600, 1))
        scale = 0.75 * 89 * 900 / 1350
        off_peak = (500_000 * 0.15 + 500_000 * 0.003 + 100_000 * 0.6) / 1e6 * scale
        self.assertAlmostEqual(r["cost_usd_off_peak"], round(off_peak, 2))
        self.assertAlmostEqual(r["cost_usd_peak"], round(2 * off_peak, 2), places=1)
        self.assertAlmostEqual(r["cost_usd_ceiling_peak"], round(2 * off_peak / 0.75, 2), places=1)

    def test_long_task_sets_the_floor(self):
        timeouts = {name: 900.0 for name in self.names}
        timeouts[self.names[5]] = 200 * 60.0                 # one 200-minute task
        summary = {"job_name": "j", "harness": "h", "model": "deepseek/deepseek-flash",
                   "tasks": {"passed": 1, "n": 1},
                   "trials": [{"task": self.names[0], "agent_sec": 900.0, "trial_sec": 900.0,
                               "n_input_tokens": 1, "n_cache_tokens": 0, "n_output_tokens": 1}]}
        r = estimate.project(summary, timeouts, summarize.PriceBook.load(PRICES), concurrency=40)
        self.assertEqual(r["wall_hours"], round(200 * 60 / 3600, 1))   # the long task, fully used

    def test_missing_tasks_is_an_error(self):
        empty = Path(self.tmp.name) / "empty"
        empty.mkdir()
        with self.assertRaises(SystemExit):
            estimate.task_timeouts(empty)


if __name__ == "__main__":
    unittest.main()
