"""Tests for invbench.timeouts: a trial's agent timeout, Harbor's way."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from invbench.timeouts import trial_agent_timeout_sec  # noqa: E402


class TimeoutTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.tasks = root / "tasks"
        (self.tasks / "digest" / "fix-git").mkdir(parents=True)
        (self.tasks / "digest" / "fix-git" / "task.toml").write_text("[agent]\ntimeout_sec = 900.0\n")
        self.trial = root / "job" / "fix-git__abc"
        self.trial.mkdir(parents=True)

    def tearDown(self):
        self.tmp.cleanup()

    def config(self, **over):
        cfg = {"task": {"path": "fix-git"}, "timeout_multiplier": 1.0, "agent_timeout_multiplier": None,
               "agent": {"override_timeout_sec": None, "max_timeout_sec": None}}
        for k, v in over.items():
            if k in ("override_timeout_sec", "max_timeout_sec"):
                cfg["agent"][k] = v
            else:
                cfg[k] = v
        (self.trial / "config.json").write_text(json.dumps(cfg))

    def test_task_timeout(self):
        self.config()
        self.assertEqual(trial_agent_timeout_sec(self.trial, self.tasks), 900.0)

    def test_multipliers_override_and_cap(self):
        self.config(timeout_multiplier=2.0)
        self.assertEqual(trial_agent_timeout_sec(self.trial, self.tasks), 1800.0)
        self.config(timeout_multiplier=2.0, agent_timeout_multiplier=0.5)
        self.assertEqual(trial_agent_timeout_sec(self.trial, self.tasks), 450.0)
        self.config(override_timeout_sec=300.0)
        self.assertEqual(trial_agent_timeout_sec(self.trial, self.tasks), 300.0)
        self.config(max_timeout_sec=600.0)
        self.assertEqual(trial_agent_timeout_sec(self.trial, self.tasks), 600.0)

    def test_unknown(self):
        self.assertIsNone(trial_agent_timeout_sec(self.trial, self.tasks))   # no config.json
        self.config(task={"path": "no-such-task"})
        self.assertIsNone(trial_agent_timeout_sec(self.trial, self.tasks))


if __name__ == "__main__":
    unittest.main()
