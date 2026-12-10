"""Tests for bench/run_tests.py: the bench tests' runner that says what was skipped, and why."""

from __future__ import annotations

import io
import itertools
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import run_tests  # noqa: E402

SUITE = '''
import unittest

class Sample(unittest.TestCase):
    def test_passes(self):
        pass

    @unittest.skip("needs a tool this host lacks")
    def test_tool(self):
        pass

    @unittest.skip("Harbor not importable: No module named 'harbor'")
    def test_harbor(self):
        pass
'''

CALLS = itertools.count()

FAILING = '''
import unittest

class Broken(unittest.TestCase):
    def test_fails(self):
        self.assertEqual(1, 2)
'''


class RunTestsTest(unittest.TestCase):
    def run_in(self, source: str, env: dict[str, str]) -> tuple[int, str]:
        """run_tests.main on a folder holding one test module; its exit code and the summary it wrote."""
        with tempfile.TemporaryDirectory() as d:
            folder = Path(d) / "suite"
            folder.mkdir()
            # A module name of its own per call, so discovery never finds one imported earlier.
            (folder / f"test_sample_{next(CALLS)}.py").write_text(source)
            summary = Path(d) / "summary.md"
            env = {"GITHUB_STEP_SUMMARY": str(summary), "BENCH_REQUIRE_HARBOR": env.get("BENCH_REQUIRE_HARBOR", "")}
            with mock.patch.dict(os.environ, env):
                code = run_tests.main([str(folder)], stream=io.StringIO())
            return code, summary.read_text()

    def test_lists_every_skip_with_its_reason(self) -> None:
        code, text = self.run_in(SUITE, {})
        self.assertEqual(code, 0)
        self.assertIn("3 run, 0 failed, 2 skipped", text)
        self.assertIn("needs a tool this host lacks", text)
        self.assertIn("Harbor not importable: No module named 'harbor'", text)
        self.assertIn("Sample.test_harbor", text)
        self.assertIn("Sample.test_tool", text)

    def test_a_harbor_skip_fails_where_harbor_is_required(self) -> None:
        code, text = self.run_in(SUITE, {"BENCH_REQUIRE_HARBOR": "1"})
        self.assertEqual(code, 1)
        self.assertIn("Harbor is required here", text)
        self.assertIn("Sample.test_harbor", text)

    def test_a_failure_fails_the_run_and_is_named(self) -> None:
        code, text = self.run_in(FAILING, {})
        self.assertEqual(code, 1)
        self.assertIn("1 run, 1 failed, 0 skipped", text)
        self.assertIn("Broken.test_fails", text)


if __name__ == "__main__":
    unittest.main()
