"""Tests for invbench.pins: one stopped, labelled container per pinned image."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from invbench import pins  # noqa: E402


class PinsTest(unittest.TestCase):
    def test_pin_creates_a_labelled_container_that_never_starts(self):
        calls = []

        def docker(*args, timeout=120):
            calls.append(args)
            return SimpleNamespace(returncode=1 if args[0] == "container" else 0, stdout="", stderr="")

        with mock.patch.object(pins, "_docker", side_effect=docker):
            self.assertEqual(pins.pin("swebench/x:latest"), "pinned")
        create = calls[-1]
        self.assertEqual(create[0], "create")
        self.assertIn(pins.pin_name("swebench/x:latest"), create)
        self.assertIn("cc.invincible-bench.pin=1", create)
        self.assertIn("cc.invincible-bench.pin-image=swebench/x:latest", create)
        self.assertEqual(create[-1], "swebench/x:latest")
        self.assertNotIn("start", [c[0] for c in calls])

    def test_pin_is_idempotent(self):
        with mock.patch.object(pins, "_docker", return_value=SimpleNamespace(returncode=0, stdout="", stderr="")):
            self.assertEqual(pins.pin("a:1"), "already")

    def test_names_are_stable_and_distinct(self):
        self.assertEqual(pins.pin_name("a:1"), pins.pin_name("a:1"))
        self.assertNotEqual(pins.pin_name("a:1"), pins.pin_name("a:2"))
        self.assertRegex(pins.pin_name("a:1"), r"^ccpin-[0-9a-f]{16}$")


if __name__ == "__main__":
    unittest.main()
