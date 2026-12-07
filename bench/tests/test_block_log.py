"""Tests for the block-log plugin (needs Harbor importable; skipped otherwise)."""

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
    from invbench import block_log
except ImportError as exc:
    block_log = None
    SKIP = f"Harbor not importable: {exc}"
else:
    SKIP = ""

LOG = "\n".join([
    "2026-12-06T12:00:01+00:00 172.31.240.5 403 1 GET raw.githubusercontent.com /harbor-framework/terminal-bench-2/main/x/tests/test_outputs.py",
    "2026-12-06T12:00:02+00:00 172.31.240.5 200 0 GET github.com /sadiqj/ocaml/info/refs",
    "2026-12-06T12:00:03+00:00 172.31.240.6 403 1 GET api.github.com /search/repositories",
    "2026-12-06T12:00:04+00:00 172.31.240.5 403 1 GET github.com /laude-institute/terminal-bench-2 with space",
])


@unittest.skipIf(block_log is None, SKIP)
class BlockLogTest(unittest.TestCase):
    def test_refusals_for_one_address(self):
        with mock.patch.object(block_log, "_docker", return_value=LOG):
            found = block_log.refusals("172.31.240.5", "a", "b")
        self.assertEqual([r["path"] for r in found],
                         ["/harbor-framework/terminal-bench-2/main/x/tests/test_outputs.py",
                          "/laude-institute/terminal-bench-2 with space"])

    def test_plugin_writes_per_trial_log(self):
        with tempfile.TemporaryDirectory() as tmp:
            job_dir = Path(tmp) / "job"
            (job_dir / "x__abc").mkdir(parents=True)
            job = SimpleNamespace(job_dir=job_dir, hooks={})
            job.on_environment_started = lambda cb: job.hooks.__setitem__("env", cb)
            job.on_agent_started = lambda cb: job.hooks.__setitem__("agent", cb)
            job.on_verification_started = lambda cb: job.hooks.__setitem__("verify", cb)
            job.on_trial_ended = lambda cb: job.hooks.__setitem__("end", cb)
            plugin = block_log.BlockLog()
            asyncio.run(plugin.on_job_start(job))
            event = SimpleNamespace(trial_name="x__abc")
            with mock.patch.object(block_log, "container_address", return_value="172.31.240.5"), \
                 mock.patch.object(block_log, "_docker", return_value=LOG):
                asyncio.run(job.hooks["env"](event))
                asyncio.run(job.hooks["agent"](event))
                asyncio.run(job.hooks["end"](event))
            lines = (job_dir / "x__abc" / "blocked-requests.log").read_text().splitlines()
            self.assertEqual(len(lines), 2)
            self.assertIn("raw.githubusercontent.com /harbor-framework/", lines[0])
            record = json.loads((job_dir / "blocked-requests.jsonl").read_text())
            self.assertEqual(record["refused"], 2)

    def test_address_looked_up_again_until_the_container_is_listed(self):
        with tempfile.TemporaryDirectory() as tmp:
            job_dir = Path(tmp) / "job"
            (job_dir / "x__abc").mkdir(parents=True)
            job = SimpleNamespace(job_dir=job_dir, hooks={})
            job.on_environment_started = lambda cb: job.hooks.__setitem__("env", cb)
            job.on_agent_started = lambda cb: job.hooks.__setitem__("agent", cb)
            job.on_verification_started = lambda cb: job.hooks.__setitem__("verify", cb)
            job.on_trial_ended = lambda cb: job.hooks.__setitem__("end", cb)
            plugin = block_log.BlockLog(lookup_tries=5, lookup_wait_sec=0.01)
            asyncio.run(plugin.on_job_start(job))
            answers = iter([None, None, "172.31.240.5"])   # listed on the third look
            with mock.patch.object(block_log, "container_address", side_effect=lambda name, network: next(answers)):
                asyncio.run(job.hooks["env"](SimpleNamespace(trial_name="x__abc")))
                asyncio.run(job.hooks["agent"](SimpleNamespace(trial_name="x__abc")))
            self.assertEqual(plugin._trials["x__abc"][0], "172.31.240.5")

    def test_reads_the_named_filter(self):
        with tempfile.TemporaryDirectory() as tmp:
            job_dir = Path(tmp) / "job"
            (job_dir / "x__abc").mkdir(parents=True)
            job = SimpleNamespace(job_dir=job_dir, hooks={})
            job.on_environment_started = lambda cb: job.hooks.__setitem__("env", cb)
            job.on_agent_started = lambda cb: job.hooks.__setitem__("agent", cb)
            job.on_verification_started = lambda cb: job.hooks.__setitem__("verify", cb)
            job.on_trial_ended = lambda cb: job.hooks.__setitem__("end", cb)
            plugin = block_log.BlockLog(filter_name="invbench-filter-swebv", network="invbench-filter-swebv-net")
            asyncio.run(plugin.on_job_start(job))
            event = SimpleNamespace(trial_name="x__abc")
            with mock.patch.object(block_log, "container_address", return_value="172.31.240.5") as addr, \
                 mock.patch.object(block_log, "_docker", return_value=LOG) as docker:
                asyncio.run(job.hooks["env"](event))
                asyncio.run(job.hooks["agent"](event))
                asyncio.run(job.hooks["end"](event))
            self.assertEqual(addr.call_args.args, ("x__abc", "invbench-filter-swebv-net"))
            self.assertEqual(docker.call_args.args[-1], "invbench-filter-swebv")

    def test_compose_project_is_harbors(self):
        from harbor.environments.docker.docker import _sanitize_docker_compose_project_name as harbors
        for trial in ("install-windows-3.11__7Do7qyF", "hello-world__bZZeEkw", "_odd__x", "fix-git__AbC123"):
            self.assertEqual(block_log.compose_project(trial), harbors(f"{trial}__env"))
        self.assertEqual(block_log.compose_project("install-windows-3.11__7Do7qyF"), "install-windows-3-11__7do7qyf__env")

    def test_lookup_finds_a_task_name_with_a_dot(self):
        seen = []

        def docker(*args, **kwargs):
            seen.append(args)
            return "cid1" if args[0] == "ps" else "172.31.240.9"

        with mock.patch.object(block_log, "_docker", side_effect=docker):
            self.assertEqual(block_log.container_address("install-windows-3.11__7Do7qyF"), "172.31.240.9")
        self.assertIn("label=com.docker.compose.project=install-windows-3-11__7do7qyf__env", seen[0])

    def test_environment_start_only_takes_the_time(self):
        """Harbor fires environment-start before the container exists; the lookup waits for agent-start."""
        with tempfile.TemporaryDirectory() as tmp:
            job_dir = Path(tmp) / "job"
            (job_dir / "x__abc").mkdir(parents=True)
            job = SimpleNamespace(job_dir=job_dir, hooks={})
            job.on_environment_started = lambda cb: job.hooks.__setitem__("env", cb)
            job.on_agent_started = lambda cb: job.hooks.__setitem__("agent", cb)
            job.on_verification_started = lambda cb: job.hooks.__setitem__("verify", cb)
            job.on_trial_ended = lambda cb: job.hooks.__setitem__("end", cb)
            plugin = block_log.BlockLog(lookup_tries=2, lookup_wait_sec=0.01)
            asyncio.run(plugin.on_job_start(job))
            with mock.patch.object(block_log, "container_address", return_value=None) as lookup:
                asyncio.run(job.hooks["env"](SimpleNamespace(trial_name="x__abc")))
            lookup.assert_not_called()
            self.assertIn("x__abc", plugin._since)

    def test_split_by_phase(self):
        found = [{"at": "2026-12-06T12:00:01+00:00"}, {"at": "2026-12-06T12:00:05+00:00"},
                 {"at": "2026-12-06T12:00:06+00:00"}]
        agent, verifier = block_log.split_by_phase(found, "2026-12-06T12:00:05+00:00")
        self.assertEqual([r["at"][17:19] for r in agent], ["01", "05"])   # the verifier's own second: the agent's
        self.assertEqual([r["at"][17:19] for r in verifier], ["06"])
        self.assertEqual(block_log.split_by_phase(found, None), (found, []))

    def test_plugin_keeps_the_verifiers_refusals_apart(self):
        with tempfile.TemporaryDirectory() as tmp:
            job_dir = Path(tmp) / "job"
            (job_dir / "x__abc").mkdir(parents=True)
            job = SimpleNamespace(job_dir=job_dir, hooks={})
            job.on_environment_started = lambda cb: job.hooks.__setitem__("env", cb)
            job.on_agent_started = lambda cb: job.hooks.__setitem__("agent", cb)
            job.on_verification_started = lambda cb: job.hooks.__setitem__("verify", cb)
            job.on_trial_ended = lambda cb: job.hooks.__setitem__("end", cb)
            plugin = block_log.BlockLog()
            asyncio.run(plugin.on_job_start(job))
            event = SimpleNamespace(trial_name="x__abc")
            with mock.patch.object(block_log, "container_address", return_value="172.31.240.5"), \
                 mock.patch.object(block_log, "_docker", return_value=LOG):
                asyncio.run(job.hooks["env"](event))
                asyncio.run(job.hooks["agent"](event))
                with mock.patch.object(block_log, "_now", return_value="2026-12-06T12:00:02+00:00"):
                    asyncio.run(job.hooks["verify"](event))
                asyncio.run(job.hooks["end"](event))
            agent = (job_dir / "x__abc" / "blocked-requests.log").read_text().splitlines()
            verifier = (job_dir / "x__abc" / "verifier-blocked-requests.log").read_text().splitlines()
            self.assertEqual(len(agent), 1)
            self.assertIn("/harbor-framework/", agent[0])
            self.assertEqual(len(verifier), 1)
            self.assertIn("/laude-institute/", verifier[0])
            record = json.loads((job_dir / "blocked-requests.jsonl").read_text())
            self.assertEqual((record["refused"], record["refused_in_verifier"]), (1, 1))

    def test_no_verifier_file_without_verifier_refusals(self):
        with tempfile.TemporaryDirectory() as tmp:
            job_dir = Path(tmp) / "job"
            (job_dir / "x__abc").mkdir(parents=True)
            job = SimpleNamespace(job_dir=job_dir, hooks={})
            job.on_environment_started = lambda cb: job.hooks.__setitem__("env", cb)
            job.on_agent_started = lambda cb: job.hooks.__setitem__("agent", cb)
            job.on_verification_started = lambda cb: job.hooks.__setitem__("verify", cb)
            job.on_trial_ended = lambda cb: job.hooks.__setitem__("end", cb)
            plugin = block_log.BlockLog()
            asyncio.run(plugin.on_job_start(job))
            event = SimpleNamespace(trial_name="x__abc")
            with mock.patch.object(block_log, "container_address", return_value="172.31.240.5"), \
                 mock.patch.object(block_log, "_docker", return_value=LOG):
                asyncio.run(job.hooks["env"](event))
                asyncio.run(job.hooks["agent"](event))
                with mock.patch.object(block_log, "_now", return_value="2026-12-06T12:00:09+00:00"):
                    asyncio.run(job.hooks["verify"](event))
                asyncio.run(job.hooks["end"](event))
            self.assertFalse((job_dir / "x__abc" / "verifier-blocked-requests.log").exists())
            self.assertEqual(len((job_dir / "x__abc" / "blocked-requests.log").read_text().splitlines()), 2)


if __name__ == "__main__":
    unittest.main()
