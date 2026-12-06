"""OpenCode's headless settings (needs Harbor importable; skipped otherwise)."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

try:
    from invbench.agents.opencode import NONINTERACTIVE_PERMISSIONS, OpenCode
except ImportError as exc:
    OpenCode = None
    SKIP = f"Harbor not importable: {exc}"
else:
    SKIP = ""


@unittest.skipIf(OpenCode is None, SKIP)
class OpenCodeNonInteractiveTest(unittest.TestCase):
    def make(self, on: bool):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        env = {"DEEPSEEK_API_KEY": "test", "INVBENCH_NONINTERACTIVE": "1" if on else ""}
        with mock.patch.dict(os.environ, env):
            return OpenCode(logs_dir=Path(tmp.name), model_name="deepseek/deepseek-flash", version="2.4.5")

    def test_off_by_default(self):
        config = self.make(False)._native_config()
        self.assertNotIn("websearch", config)
        self.assertNotIn("permissions", config)

    def test_on(self):
        agent = self.make(True)
        config = agent._native_config()
        self.assertIs(config["websearch"], False)
        self.assertEqual(config["permissions"][-2:], NONINTERACTIVE_PERMISSIONS)
        self.assertEqual(config["permissions"][-1], {"action": "question", "resource": "*", "effect": "deny"})
        # What lands in the container's opencode.json
        written = agent._build_register_config_command()
        self.assertIn('"websearch": false', written)
        self.assertIn('"action": "question"', written)
        self.assertIn("deepseek", json.dumps(config.get("providers")))


if __name__ == "__main__":
    unittest.main()
