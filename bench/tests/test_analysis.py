"""Tests for invbench.analysis: the cross-harness grid and Invincible-agent failure categories."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from invbench import analysis  # noqa: E402


def summary(harness, outcomes):
    trials = []
    for task, out in outcomes.items():
        trials.append({"task": task, "passed": out == "p", "reward": None if out == "e" else (1.0 if out == "p" else 0.0),
                       "exception": "AgentTimeoutError" if out == "e" else None})
    return {"harness": harness, "trials": trials}


class GridTest(unittest.TestCase):
    def test_priority_list(self):
        s = [summary("invincible-agent", {"a": "f", "b": "p", "c": "f", "d": "p"}),
             summary("claude-code", {"a": "p", "b": "p", "c": "f", "d": "f"}),
             summary("goose", {"a": "p", "b": "f", "c": "p", "d": "f"}),
             summary("droid", {"a": "e", "b": "p", "c": "f", "d": "f"})]
        out = analysis.grid(s, "invincible-agent")
        self.assertIn("| a | ✗ | ✓ | ✓ | E | 2/4 |", out)
        self.assertIn("| **Passed** | **2** | **2** | **2** | **1** | |", out)
        self.assertIn("(1 tasks)", out)                       # only a: c has one rival pass
        self.assertIn("| a | 2: claude-code, goose |", out)
        self.assertIn("Passed only by invincible-agent: d.", out)


class FailuresTest(unittest.TestCase):
    def make_trial(self, root, name, reward, final=None, exc=None, failed_tests=()):
        d = root / f"{name}__x"
        (d / "agent").mkdir(parents=True)
        (d / "verifier").mkdir()
        (d / "result.json").write_text(json.dumps({
            "task_name": name,
            "verifier_result": None if reward is None else {"rewards": {"reward": reward}},
            "exception_info": {"exception_type": exc} if exc else None,
            "agent_execution": {"started_at": "2026-12-06T08:00:00Z", "finished_at": "2026-12-06T08:15:00Z"},
        }))
        lines = [{"type": "start"}, {"type": "usage", "input_tokens": 1, "output_tokens": 1}]
        if final:
            lines.append({"type": "final", **final})
        (d / "agent" / "invincible-agent.jsonl").write_text("\n".join(json.dumps(l) for l in lines) + "\n")
        tests = [{"name": f"test_x.py::{t}", "status": "failed"} for t in failed_tests]
        (d / "verifier" / "ctrf.json").write_text(json.dumps({"results": {"tests": tests}}))

    def test_categories(self):
        with tempfile.TemporaryDirectory() as tmp:
            job, tasks = Path(tmp) / "job", Path(tmp) / "tasks"
            job.mkdir()
            for name in ("a", "b", "c", "d"):
                (tasks / "digest" / name).mkdir(parents=True)
                (tasks / "digest" / name / "task.toml").write_text("[agent]\ntimeout_sec = 900.0\n")
            self.make_trial(job, "a", 0.0, final={"status": "done", "turns": 9, "counters": {"tool_calls": 8, "tool_errors": 2}}, failed_tests=["test_one", "test_two"])
            self.make_trial(job, "b", 0.0, exc="AgentTimeoutError")
            self.make_trial(job, "c", 0.0, final={"status": "max_turns", "turns": 200, "counters": {}})
            self.make_trial(job, "d", 1.0, final={"status": "done", "turns": 3, "counters": {}})
            out = analysis.failures(job, tasks)
        self.assertIn("3 tasks not passed", out)
        self.assertIn("| said done, tests failed | 1 |", out)
        self.assertIn("| cut off at the time limit | 1 |", out)
        self.assertIn("| turn limit | 1 |", out)
        self.assertIn("test_one, test_two", out)
        self.assertIn("tool_errors 2", out)
        self.assertNotIn("| d |", out)


if __name__ == "__main__":
    unittest.main()
