"""Tests for the final-patch plugin (needs Harbor importable; skipped otherwise)."""

from __future__ import annotations

import asyncio
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

try:
    from invbench import final_patch
except ImportError as exc:
    final_patch = None
    SKIP = f"Harbor not importable: {exc}"
else:
    SKIP = ""

PATCH = "diff --git a/x.py b/x.py\n--- a/x.py\n+++ b/x.py\n@@ -1 +1 @@\n-a\n+b\n"


class FakeJob:
    def __init__(self, job_dir: Path):
        self.job_dir = job_dir
        self.hooks: dict[str, list] = {"agent_start": [], "agent_end": [], "verify": []}

    def on_agent_started(self, cb):
        self.hooks["agent_start"].append(cb)

    def on_agent_ended(self, cb):
        self.hooks["agent_end"].append(cb)

    def on_verification_started(self, cb):
        self.hooks["verify"].append(cb)


@unittest.skipIf(final_patch is None, SKIP)
class FinalPatchTest(unittest.TestCase):
    def test_patch_taken_once_before_the_verifier(self):
        with tempfile.TemporaryDirectory() as tmp:
            job_dir = Path(tmp) / "job"
            (job_dir / "t__abc").mkdir(parents=True)
            job = FakeJob(job_dir)
            plugin = final_patch.FinalPatch(lookup_wait_sec=0.01)
            asyncio.run(plugin.on_job_start(job))
            event = SimpleNamespace(trial_name="t__abc")
            with mock.patch.object(final_patch, "main_container", return_value="cid"), \
                 mock.patch.object(final_patch, "head", return_value="a" * 40), \
                 mock.patch.object(final_patch, "final_patch", return_value=PATCH) as take:
                asyncio.run(job.hooks["agent_start"][0](event))
                asyncio.run(job.hooks["agent_end"][0](event))
                asyncio.run(job.hooks["verify"][0](event))     # the same trial: no second patch
            self.assertEqual(take.call_count, 1)
            self.assertEqual(take.call_args.args, ("cid", "/testbed", "a" * 40))
            self.assertEqual((job_dir / "t__abc" / "final-patch.diff").read_text(), PATCH)
            (line,) = (job_dir / "final-patches.jsonl").read_text().splitlines()
            self.assertEqual(json.loads(line)["files"], ["x.py"])

    def test_finds_the_container_by_harbors_project_name(self):
        seen = []

        def run(args, timeout=300):
            seen.append(args)
            return subprocess.CompletedProcess(args, 0, stdout="cid1\n", stderr="")

        with mock.patch.object(final_patch, "_run", side_effect=run):
            self.assertEqual(final_patch.main_container("install-windows-3.11__7Do7qyF"), "cid1")
        self.assertIn("label=com.docker.compose.project=install-windows-3-11__7do7qyf__env", seen[0])

    def test_no_repository_no_patch(self):
        with tempfile.TemporaryDirectory() as tmp:
            job_dir = Path(tmp) / "job"
            (job_dir / "t__abc").mkdir(parents=True)
            job = FakeJob(job_dir)
            plugin = final_patch.FinalPatch(lookup_tries=2, lookup_wait_sec=0.01)
            asyncio.run(plugin.on_job_start(job))
            event = SimpleNamespace(trial_name="t__abc")
            with mock.patch.object(final_patch, "main_container", return_value=None):
                asyncio.run(job.hooks["agent_start"][0](event))
                asyncio.run(job.hooks["agent_end"][0](event))
            self.assertFalse((job_dir / "t__abc" / "final-patch.diff").exists())

    def test_runs_the_hardened_script_as_the_repository_owner(self):
        calls = []

        def run(args, timeout=300):
            calls.append(args)
            out = "1000:1000\n" if "stat" in args else PATCH
            return SimpleNamespace(returncode=0, stdout=out, stderr="")

        with mock.patch.object(final_patch, "_run", side_effect=run):
            self.assertEqual(final_patch.final_patch("cid", "/testbed", "a" * 40), PATCH)
        exec_call = calls[-1]
        self.assertEqual(exec_call[:5], ["docker", "exec", "--user", "1000:1000", "cid"])
        self.assertEqual(exec_call[5:8], ["sh", "-c", final_patch.PATCH_SCRIPT])
        self.assertEqual(exec_call[-2:], ["/testbed", "a" * 40])
        for flag in ("--no-ext-diff", "--no-textconv", "core.fsmonitor=false", "core.hooksPath=/dev/null",
                     "diff.external=", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1", "--template="):
            self.assertIn(flag, final_patch.PATCH_SCRIPT)

    def test_a_failed_diff_is_an_error_not_an_empty_patch(self):
        with mock.patch.object(final_patch, "_run", return_value=SimpleNamespace(returncode=3, stdout="", stderr="bad")):
            with self.assertRaises(OSError):
                final_patch.final_patch("cid", "/testbed", "a" * 40)


if __name__ == "__main__":
    unittest.main()
