"""Tests for the final-patch plugin (needs Harbor importable; skipped otherwise)."""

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
        self.hooks: dict[str, list] = {"env": [], "agent_end": [], "verify": []}

    def on_environment_started(self, cb):
        self.hooks["env"].append(cb)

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
                asyncio.run(job.hooks["env"][0](event))
                asyncio.run(job.hooks["agent_end"][0](event))
                asyncio.run(job.hooks["verify"][0](event))     # the same trial: no second patch
            self.assertEqual(take.call_count, 1)
            self.assertEqual(take.call_args.args, ("cid", "/testbed", "a" * 40))
            self.assertEqual((job_dir / "t__abc" / "final-patch.diff").read_text(), PATCH)
            (line,) = (job_dir / "final-patches.jsonl").read_text().splitlines()
            self.assertEqual(json.loads(line)["files"], ["x.py"])

    def test_no_repository_no_patch(self):
        with tempfile.TemporaryDirectory() as tmp:
            job_dir = Path(tmp) / "job"
            (job_dir / "t__abc").mkdir(parents=True)
            job = FakeJob(job_dir)
            plugin = final_patch.FinalPatch(lookup_tries=2, lookup_wait_sec=0.01)
            asyncio.run(plugin.on_job_start(job))
            event = SimpleNamespace(trial_name="t__abc")
            with mock.patch.object(final_patch, "main_container", return_value=None):
                asyncio.run(job.hooks["env"][0](event))
                asyncio.run(job.hooks["agent_end"][0](event))
            self.assertFalse((job_dir / "t__abc" / "final-patch.diff").exists())

    def test_untracked_files_listed_with_their_diffs(self):
        script = final_patch.UNTRACKED.format(repo="/testbed")
        self.assertIn("ls-files --others --exclude-standard -z", script)
        self.assertIn("diff --no-index --binary -- /dev/null", script)


if __name__ == "__main__":
    unittest.main()
