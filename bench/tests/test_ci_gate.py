"""Tests for the CI gate plugin's hold logic (needs Harbor importable; skipped otherwise)."""

from __future__ import annotations

import asyncio
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

try:
    from invbench import ci_gate
except ImportError as exc:  # Harbor not installed in this interpreter
    ci_gate = None
    SKIP = f"Harbor not importable: {exc}"
else:
    SKIP = ""


class FakeJob:
    def __init__(self, job_dir: Path):
        self.job_dir = job_dir
        self.hooks = []

    def on_trial_started(self, callback):
        self.hooks.append(callback)


@unittest.skipIf(ci_gate is None, SKIP)
class CiGateTest(unittest.TestCase):
    def test_holds_until_ci_finishes(self):
        answers = iter(["GitHub Actions job (Runner.Worker pid 1)", "GitHub Actions job (Runner.Worker pid 1)", None])
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(ci_gate, "ci_busy", lambda: next(answers)):
            gate = ci_gate.CiGate(poll_sec=0.01)
            job = FakeJob(Path(tmp))
            asyncio.run(gate.on_job_start(job))
            self.assertEqual(len(job.hooks), 1)
            asyncio.run(job.hooks[0](SimpleNamespace(trial_name="t1")))
            asyncio.run(gate.on_job_end(None))
            events = [json.loads(line)["event"] for line in (Path(tmp) / "ci-gate.jsonl").read_text().splitlines()]
            self.assertEqual(events, ["armed", "hold", "release", "job-end"])

    def test_no_hold_when_idle(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(ci_gate, "ci_busy", lambda: None):
            gate = ci_gate.CiGate(poll_sec=0.01)
            job = FakeJob(Path(tmp))
            asyncio.run(gate.on_job_start(job))
            asyncio.run(job.hooks[0](SimpleNamespace(trial_name="t1")))
            events = [json.loads(line)["event"] for line in (Path(tmp) / "ci-gate.jsonl").read_text().splitlines()]
            self.assertEqual(events, ["armed"])

    def test_rejects_bad_poll(self):
        with self.assertRaises(ValueError):
            ci_gate.CiGate(poll_sec=0)

    def test_pgrep_error_fails_closed(self):
        result = SimpleNamespace(returncode=3, stdout="")
        with mock.patch.object(ci_gate.subprocess, "run", return_value=result):
            self.assertIn("pgrep failed", ci_gate.ci_busy())

    def test_forgejo_container_counts_as_ci(self):
        calls = [SimpleNamespace(returncode=1, stdout=""),
                 SimpleNamespace(returncode=0, stdout="web\nFORGEJO-ACTIONS-TASK-42_WORKFLOW-ci\n")]
        with mock.patch.object(ci_gate.subprocess, "run", side_effect=calls):
            self.assertIn("Forgejo", ci_gate.ci_busy())


if __name__ == "__main__":
    unittest.main()
