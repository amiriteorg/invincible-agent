"""bench/rerun_unstarted.py: run again exactly the trials of a TB2 job whose agent never started, as a part of that run.

On a made-up job and rig: which trials it picks (development tasks only, the others never opened), the run it builds (the
job's own settings, overlays and commits, Harbor's retry for setup timeouts), what it refuses, and its check of the part.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

BENCH = Path(__file__).resolve().parents[1]
SCRIPT = BENCH / "rerun_unstarted.py"
BASH = "/bin/bash"

STUB = r"""#!/usr/bin/env bash
# A stand-in for bench/run.sh (or meter.sh): records its argv and the rig's settings, then makes the part's job.
python3 -I - "$@" <<'EOF'
import json, os, sys
from pathlib import Path
argv = sys.argv[1:]
env = {k: v for k, v in os.environ.items() if k.startswith("INVBENCH_")}
Path(os.environ["FAKE_CAPTURE"]).write_text(json.dumps({"argv": argv, "env": env}))
if os.environ.get("FAKE_NO_JOB"):
    sys.exit(3)
name = argv[argv.index("--job-name") + 1] if "--job-name" in argv else None
if name is None:   # meter.sh run --cap C --label L MODEL ...
    label, model = argv[argv.index("--label") + 1], argv[argv.index("--label") + 2]
    tasks = [argv[i + 1] for i, a in enumerate(argv) if a == "--task"]
    name = f"{label}__invincible-agent__{model.replace('/', '-')}__named{len(tasks)}"
job = Path(os.environ["FAKE_JOBS"]) / name
tasks = [argv[i + 1] for i, a in enumerate(argv) if a == "--task"]
for t in tasks:
    d = job / f"{t}__new"
    d.mkdir(parents=True)
    started = None if t in os.environ.get("FAKE_STILL_HUNG", "").split() else {"started_at": "x"}
    exc = {"exception_type": "AgentSetupTimeoutError"} if started is None else None
    d.joinpath("result.json").write_text(json.dumps({"agent_execution": started, "exception_info": exc,
                                                     "agent_info": {"version": os.environ.get("FAKE_VERSION", "2.1.337")}}))
rec = json.loads(Path(os.environ["FAKE_RECORD"]).read_text())
rec["rig_commit"] = os.environ.get("FAKE_RIG_COMMIT", rec["rig_commit"])
rec["extra_compose"] = [] if os.environ.get("FAKE_DROP_EXTRA") else [p for p in os.environ.get("INVBENCH_EXTRA_COMPOSE", "").split(":") if p]
job.joinpath("invbench-run.json").write_text(json.dumps(rec))
EOF
"""


class RerunTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()   # the tool resolves paths (macOS: /var is /private/var)
        self.jobs = self.root / "jobs"
        self.jobs.mkdir()
        self.splits = self.root / "tb2-2.0.json"
        self.splits.write_text(json.dumps({"dev": ["a-task", "b-task", "c-task", "d-task"], "heldout": ["secret-task"]}))

    def tearDown(self):
        self.tmp.cleanup()

    def rig(self, bench_overlays: bool = False) -> tuple[Path, str]:
        rig = self.root / "rig"
        (rig / "bench" / "compose").mkdir(parents=True)
        for name in ("debian-archive.yaml", "benchmark-block.yaml", "labels.yaml", "apt-net.yaml"):
            (rig / "bench" / "compose" / name).write_text("services: {}\n")
        for name in ("run.sh", "meter.sh"):
            (rig / "bench" / name).write_text(STUB + ('\n# BENCH_OVERLAYS=("$RIG_DIR/compose/debian-archive.yaml" "$RIG_DIR/compose/apt-net.yaml")\n'
                                                      if bench_overlays and name == "run.sh" else ""))
            (rig / "bench" / name).chmod(0o755)
        g = ["git", "-C", str(rig), "-c", "user.name=t", "-c", "user.email=t@t"]
        subprocess.run([*g, "init", "-q"], check=True)
        subprocess.run([*g, "add", "-A"], check=True)
        subprocess.run([*g, "commit", "-q", "-m", "rig"], check=True)
        return rig, subprocess.run(["git", "-C", str(rig), "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()

    def job(self, rig_commit: str, harness: str = "claude-code", name: str | None = None, **record) -> Path:
        name = name or f"tb2-repeat-2__{harness}__deepseek-deepseek-flash__all"
        job = self.jobs / name
        job.mkdir()
        rec = {"benchmark": "terminal-bench-2.0", "harness": harness, "model": "deepseek/deepseek-flash", "rig_commit": rig_commit,
               "agent_source_commit": None, "concurrency": 4,
               "extra_compose": ["bench/compose/debian-archive.yaml", "/srv/old-rig/bench/compose/benchmark-block.yaml"],
               "benchmark_block": "filter", "install_cache": "lock", "noninteractive": "on", "peak_hold": None, **record}
        (job / "invbench-run.json").write_text(json.dumps(rec))
        self.record = job / "invbench-run.json"

        def trial(task: str, exc: str | None, started: bool, reward=None):
            d = job / f"{task}__x"
            d.mkdir()
            d.joinpath("result.json").write_text(json.dumps({
                "exception_info": {"exception_type": exc} if exc else None,
                "agent_execution": {"started_at": "x"} if started else None,
                "verifier_result": {"rewards": {"reward": reward}} if reward is not None else None,
                "agent_info": {"version": "2.1.337"}}))
        trial("a-task", None, True, 1.0)
        trial("b-task", "AgentSetupTimeoutError", False)
        trial("c-task", "EnvironmentStartTimeoutError", False)
        trial("d-task", "AgentTimeoutError", True)      # started, then failed: a failed task, not re-run
        (job / "secret-task__x").mkdir()                 # held out: never opened (no result.json at all)
        return job

    def run_tool(self, job: Path, rig: Path, *args: str, **env: str) -> subprocess.CompletedProcess:
        e = {**os.environ, "FAKE_CAPTURE": str(self.root / "capture.json"), "FAKE_JOBS": str(self.jobs),
             "FAKE_RECORD": str(getattr(self, "record", "")), **env}
        return subprocess.run([sys.executable, "-I", str(SCRIPT), str(job), "--rig", str(rig), "--splits", str(self.splits), *args],
                              capture_output=True, text=True, timeout=120, env=e)

    def test_the_plan_is_the_jobs_own_run_of_exactly_its_never_started_trials(self):
        rig, sha = self.rig()
        job = self.job(sha)
        plan = self.run_tool(job, rig, "--json")
        self.assertEqual(plan.returncode, 0, plan.stderr)
        p = json.loads(plan.stdout)
        self.assertEqual(p["tasks"], ["b-task", "c-task"])
        self.assertEqual(p["job_name"], "tb2-repeat-2-rerun__claude-code__deepseek-deepseek-flash__named2")
        self.assertEqual(p["command"][:4], [str(rig / "bench" / "run.sh"), "claude-code", "deepseek/deepseek-flash", "--job-name"])
        cmd = p["command"]
        self.assertEqual([cmd[i + 1] for i, a in enumerate(cmd) if a == "--task"], ["b-task", "c-task"])
        self.assertEqual(cmd[cmd.index("--"):], ["--", "-k", "1"], "no retries unless asked: the new runs have none")
        retried = json.loads(self.run_tool(job, rig, "--json", "--retries", "2").stdout)["command"]
        self.assertEqual(retried[retried.index("--"):], ["--", "-k", "1", "--max-retries", "2", "--retry-include", "AgentSetupTimeoutError"])
        self.assertEqual(cmd[cmd.index("--concurrency") + 1], "2")
        self.assertNotIn("--agent-ref", cmd)
        env = p["env"]
        self.assertEqual((env["INVBENCH_BENCHMARK"], env["INVBENCH_BLOCK_BENCHMARK"], env["INVBENCH_INSTALL_CACHE"], env["INVBENCH_NONINTERACTIVE"]),
                         ("terminal-bench-2.0", "1", "1", "1"))
        self.assertNotIn("INVBENCH_PEAK_HOLD", env)
        # The launcher's overlay, from this rig; the block overlay is the rig's own, added by run.sh itself.
        self.assertEqual(env["INVBENCH_EXTRA_COMPOSE"], str(rig / "bench" / "compose" / "debian-archive.yaml"))
        self.assertEqual(p["join"], f"{job}+{self.jobs / p['job_name']}")
        self.assertFalse((self.root / "capture.json").exists(), "a plan runs nothing")

    def test_run_runs_it_and_checks_the_part(self):
        rig, sha = self.rig()
        job = self.job(sha)
        done = self.run_tool(job, rig, "--run")
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        cap = json.loads((self.root / "capture.json").read_text())
        self.assertEqual([cap["argv"][i + 1] for i, a in enumerate(cap["argv"]) if a == "--task"], ["b-task", "c-task"])
        self.assertEqual(cap["env"]["INVBENCH_BLOCK_BENCHMARK"], "1")
        self.assertIn(f"{job}+{self.jobs / 'tb2-repeat-2-rerun__claude-code__deepseek-deepseek-flash__named2'}", done.stdout)
        # A part whose trial never started again, or whose rig or harness version differs, isn't the same run.
        for env, said in ((dict(FAKE_STILL_HUNG="c-task"), "c-task"), (dict(FAKE_RIG_COMMIT="0" * 40), "rig commit"),
                          (dict(FAKE_VERSION="2.1.400"), "harness version")):
            (self.root / "capture.json").unlink()
            part = self.jobs / "tb2-repeat-2-rerun2__claude-code__deepseek-deepseek-flash__named2"
            bad = self.run_tool(job, rig, "--run", "--label-suffix", "rerun2", **env)
            self.assertEqual(bad.returncode, 1, (env, bad.stdout, bad.stderr))
            self.assertIn(said, bad.stdout + bad.stderr)
            subprocess.run(["rm", "-rf", str(part)], check=True)

    def test_invincible_agent_is_built_from_the_jobs_own_commit(self):
        rig, sha = self.rig()
        job = self.job(sha, harness="invincible-agent", agent_source_commit="6a2a2a56407b60ca658852f71545728c0f148fcb")
        p = json.loads(self.run_tool(job, rig, "--json").stdout)
        self.assertEqual(p["command"][p["command"].index("--agent-ref") + 1], "6a2a2a56407b60ca658852f71545728c0f148fcb")

    def test_a_metered_job_goes_through_the_proxy_again_with_a_cap(self):
        rig, sha = self.rig()
        job = self.job(sha, harness="invincible-agent", agent_source_commit="6a2a2a56407b60ca658852f71545728c0f148fcb",
                       model_route={"upstream": "deepseek"}, extra_compose=["/srv/old-rig/bench/compose/meter.yaml"])
        refused = self.run_tool(job, rig, "--json")
        self.assertEqual(refused.returncode, 2)
        self.assertIn("--cap", refused.stderr)
        p = json.loads(self.run_tool(job, rig, "--json", "--cap", "0.5").stdout)
        self.assertEqual(p["command"][:6], [str(rig / "bench" / "meter.sh"), "run", "--cap", "0.5", "--label", "tb2-repeat-2-rerun"])
        self.assertNotIn("INVBENCH_EXTRA_COMPOSE", p["env"], "meter.yaml is the rig's own")

    def test_a_rig_that_adds_the_tb2_overlays_itself_isnt_given_them_again(self):
        rig, sha = self.rig(bench_overlays=True)
        job = self.job(sha, extra_compose=["/srv/old-rig/bench/compose/debian-archive.yaml", "/srv/old-rig/bench/compose/apt-net.yaml",
                                           "/srv/old-rig/bench/compose/benchmark-block.yaml"])
        p = json.loads(self.run_tool(job, rig, "--json").stdout)
        self.assertNotIn("INVBENCH_EXTRA_COMPOSE", p["env"])

    def test_extra_overlays_retries_and_named_tasks(self):
        rig, sha = self.rig()
        job = self.job(sha)
        extra = self.root / "apt-net.yaml"
        extra.write_text("services: {}\n")
        p = json.loads(self.run_tool(job, rig, "--json", "--extra-overlay", str(extra), "--task", "secret-task").stdout)
        self.assertEqual(p["env"]["INVBENCH_EXTRA_COMPOSE"], f"{rig / 'bench' / 'compose' / 'debian-archive.yaml'}:{extra}")
        self.assertEqual(p["extra_overlays"], [str(extra)])
        self.assertEqual(p["command"][p["command"].index("--"):], ["--", "-k", "1"])
        self.assertEqual(p["tasks"], ["b-task", "c-task", "secret-task"], "a task named on the command line, never read")

    def test_the_plan_names_the_added_overlay(self):
        rig, sha = self.rig()
        job = self.job(sha)
        extra = self.root / "debian-mirrors.yaml"
        extra.write_text("services: {}\n")
        text = self.run_tool(job, rig, "--extra-overlay", str(extra))
        self.assertEqual(text.returncode, 0, text.stderr)
        self.assertIn(f"added overlays: {extra}", text.stdout)

    def test_a_part_whose_record_lacks_an_added_overlay_doesnt_complete_the_run(self):
        # The mirror overlay is the fix for the setups that never started: a part that ran without it isn't the run the
        # head-to-head's new runs are, however its trials came out.
        rig, sha = self.rig()
        job = self.job(sha)
        extra = self.root / "debian-mirrors.yaml"
        extra.write_text("services: {}\n")
        done = self.run_tool(job, rig, "--run", "--extra-overlay", str(extra))
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        bad = self.run_tool(job, rig, "--run", "--extra-overlay", str(extra), "--label-suffix", "rerun2", FAKE_DROP_EXTRA="1")
        self.assertEqual(bad.returncode, 1, bad.stdout + bad.stderr)
        self.assertIn(f"the part's record doesn't list the overlay {extra}", bad.stdout)

    def test_what_it_refuses(self):
        rig, sha = self.rig()
        for case, kwargs, args, said in (
            ("another rig commit", dict(rig_commit="1" * 40), (), "isn't at the job's rig commit"),
            ("a dirty rig", dict(rig_commit=sha + "+dirty"), (), "dirty"),
        ):
            with self.subTest(case=case):
                job = self.job(**{"name": f"tb2-x-{abs(hash(case))}__claude-code__m__all", **kwargs})
                r = self.run_tool(job, rig, "--json", *args)
                self.assertEqual(r.returncode, 2, r.stdout)
                self.assertIn(said, r.stderr)
        held = self.job(sha, name="heldout-before__claude-code__m__all")
        r = self.run_tool(held, rig, "--json")
        self.assertEqual(r.returncode, 2)
        self.assertIn("held-out", r.stderr)
        clean = self.jobs / "tb2-clean__claude-code__m__all"
        clean.mkdir()
        (clean / "invbench-run.json").write_text(self.record.read_text())
        r = self.run_tool(clean, rig, "--json")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)["tasks"], [], "nothing to run again")


if __name__ == "__main__":
    unittest.main()
