"""Tests for the peak gate plugin's hold logic (needs Harbor importable; skipped otherwise)."""

from __future__ import annotations

import asyncio
import json
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

try:
    from invbench import peak_gate
except ImportError as exc:  # Harbor not installed in this interpreter
    peak_gate = None
    SKIP = f"Harbor not importable: {exc}"
else:
    SKIP = ""


def utc(text: str) -> datetime:
    return datetime.fromisoformat(text).replace(tzinfo=timezone.utc)


class FakeJob:
    def __init__(self, job_dir: Path, model: str | None = "deepseek/deepseek-flash", multiplier: float = 1.0):
        self.job_dir = job_dir
        self.config = SimpleNamespace(agents=[SimpleNamespace(model_name=model)], timeout_multiplier=multiplier)
        self.hooks = []

    def on_trial_started(self, callback):
        self.hooks.append(callback)


async def no_sleep(_seconds):
    return None


@unittest.skipIf(peak_gate is None, SKIP)
class PeakGateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.tasks = root / "tasks"
        for task, limit in (("long-task", 3600), ("short-task", 600)):
            d = self.tasks / "c0ffee" / task
            d.mkdir(parents=True)
            (d / "task.toml").write_text(f"[agent]\ntimeout_sec = {limit}\n")
        self.runs = 0

    def tearDown(self):
        self.tmp.cleanup()

    def run_trial(self, trial: str, times: list[str], multiplier: float = 1.0, model="deepseek/deepseek-flash"):
        gate = peak_gate.PeakGate(tasks_dir=str(self.tasks), poll_sec=0.01)
        clock = iter(utc(t) for t in times)
        gate.clock = lambda: next(clock)
        self.runs += 1
        job_dir = Path(self.tmp.name) / f"job{self.runs}"
        job = FakeJob(job_dir, model, multiplier)
        asyncio.run(gate.on_job_start(job))
        with mock.patch.object(peak_gate.asyncio, "sleep", no_sleep):
            for hook in job.hooks:
                asyncio.run(hook(SimpleNamespace(trial_name=trial)))
        asyncio.run(gate.on_job_end(None))
        return job, [json.loads(line) for line in (job_dir / "peak-gate.jsonl").read_text().splitlines()]

    def test_a_task_that_could_run_into_the_window_waits_for_its_end(self):
        # Tuesday 00:30: 10 min setup + 60 min agent reach past 01:00, so it waits for 04:00
        _, log = self.run_trial("long-task__abc", ["2026-12-08T00:30:00", "2026-12-08T02:00:00", "2026-12-08T04:00:00"])
        self.assertEqual([r["event"] for r in log], ["armed", "hold", "release", "job-end"])
        hold = log[1]
        self.assertEqual((hold["task"], hold["span_sec"], hold["until"]), ("long-task", 4200, "2026-12-08T04:00:00+00:00"))
        self.assertEqual(log[-1]["holds"], 1)

    def test_a_short_task_still_starts_before_the_window(self):
        # 10 + 10 minutes from 00:30 end at 00:50
        _, log = self.run_trial("short-task__abc", ["2026-12-08T00:30:00"])
        self.assertEqual([r["event"] for r in log], ["armed", "job-end"])

    def test_the_timeout_multiplier_counts(self):
        # 600 s x 2.5 + 600 s setup = 35 min from 00:30 reach 01:05
        _, log = self.run_trial("short-task__abc", ["2026-12-08T00:30:00", "2026-12-08T04:00:00"], multiplier=2.5)
        self.assertEqual([r["event"] for r in log], ["armed", "hold", "release", "job-end"])
        self.assertEqual(log[1]["span_sec"], 2100)

    def test_an_unknown_task_counts_as_the_longest_known(self):
        _, log = self.run_trial("mystery__abc", ["2026-12-08T00:30:00", "2026-12-08T04:00:00"])
        self.assertEqual(log[1]["span_sec"], 4200)

    def test_weekends_and_unscheduled_models_never_hold(self):
        _, log = self.run_trial("long-task__abc", ["2026-12-12T00:30:00"])          # Saturday
        self.assertEqual([r["event"] for r in log], ["armed", "job-end"])
        job, log = self.run_trial("long-task__abc", [], model="someone/unpriced-model")
        self.assertEqual((job.hooks, log[0]["peak_schedule"]), ([], False))
        job, _ = self.run_trial("long-task__abc", [], model=None)                   # the oracle
        self.assertEqual(job.hooks, [])

    def test_rejects_bad_settings(self):
        with self.assertRaises(ValueError):
            peak_gate.PeakGate(poll_sec=0)
        with self.assertRaises(ValueError):
            peak_gate.PeakGate(setup_allowance_sec=-1)


if __name__ == "__main__":
    unittest.main()
