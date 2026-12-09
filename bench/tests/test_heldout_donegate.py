"""bench/plans/heldout-donegate.sh, the done-gate's and fixes 1-3's held-out batches, run for real in a sandbox.

The fakes are test_meter_scripts': Docker, Harbor, the proxy's control socket and the root check. No
model is called, no container starts and nothing runs as root. The dry run goes through the real
bench/run.sh and bench/meter.sh. The paid runs go through the real bench/meter.sh, beside a stand-in
run.sh that records each call. These tests need bash 4 or later and curl; they are skipped without them.
"""

from __future__ import annotations

import json
import os
import shutil
import signal
import subprocess
import sys
import time
import unittest
from pathlib import Path

from test_meter_scripts import BASH, CURL, SKIP, TOKEN, Sandbox, _script, start_control

BENCH = Path(__file__).resolve().parents[1]
PLAN = BENCH / "plans" / "heldout-donegate.sh"
ORDER = BENCH / "datasets" / "terminal-bench-2.0.order"
MODEL = "deepseek/deepseek-flash"
# The fixes arm's commit is given on the day (--fixes-commit); any full hash stands in for it here.
FIXES = "0123456789abcdef0123456789abcdef01234567"
COMMITS = {"before": "4fabe1c22bfd98c29e3422a304b905d21ad44698",   # 0.2.0, with #85
           "gate": "b52451322e7632d554b5245433c651c119b6b895",     # main before fix 1: #87 and later
           "fixes": FIXES}                                          # main after fixes 1-3
ARMS = ("before", "gate", "fixes")
# The 15 held-out tasks: A2's 21 (docs/cross-model.md) without the 5 of them that Invincible-agent failed in
# the TB2 repeats' first run, which shaped #85-#90, and without polyglot-rust-c, mined after run 1 (9 Dec).
TASKS = ["regex-log", "query-optimize", "reshard-c4-data", "overfull-hbox", "chess-best-move",
         "llm-inference-batching-scheduler", "largest-eigenval", "count-dataset-tokens", "raman-fitting",
         "vulnerable-secret", "kv-store-grpc", "path-tracing-reverse", "pypi-server",
         "torch-tensor-parallelism", "mailman"]
SWITCHES = {"INVBENCH_BLOCK_BENCHMARK": "1", "INVBENCH_NONINTERACTIVE": "1", "INVBENCH_INSTALL_CACHE": "1",
            "INVBENCH_PEAK_HOLD": "1", "INVBENCH_BENCHMARK": "terminal-bench-2.0"}


def job(arm: str, suffix: str = "") -> str:
    label = f"heldout-{arm}" + (f"-{suffix}" if suffix else "")
    return f"{label}__invincible-agent__deepseek-deepseek-flash__named15"


def task_args() -> list[str]:
    return [a for t in TASKS for a in ("--task", t)]


def read_jsonl(path: Path) -> list[dict]:
    if not path.is_file():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]


class TasksTest(unittest.TestCase):
    def test_the_tasks_are_terminal_bench_tasks_and_none_is_off_limits(self):
        order = {line.strip() for line in ORDER.read_text(encoding="utf-8").splitlines()
                 if line.strip() and not line.startswith("#")}
        self.assertEqual(len(TASKS), 15)
        self.assertEqual(len(set(TASKS)), 15)
        self.assertNotIn("polyglot-rust-c", TASKS)   # development data since run 1's mining
        self.assertEqual([t for t in TASKS if t not in order], [])
        self.assertEqual([t for t in TASKS if t.startswith("dna-")], [])   # dna-assembly and dna-insert


@unittest.skipUnless(BASH and CURL, SKIP)
class DryRunTest(unittest.TestCase):
    """The default: the proxy's route and both arms resolved by the real rig scripts; nothing paid."""

    def setUp(self):
        self.box = Sandbox(self)
        self.harbor_calls = self.box.tmp / "harbor.jsonl"
        # Harbor's stand-in records every call; a call that isn't a dry run fails the test.
        _script(self.box.root / "tools" / "venv" / "bin" / "harbor", f"""
            #!{sys.executable}
            import json, os, sys
            argv = sys.argv[1:]
            keys = ["INVBENCH_METER_TOKEN", "DEEPSEEK_API_KEY"]
            with open({str(self.harbor_calls)!r}, "a") as fh:
                fh.write(json.dumps({{"argv": argv, "env": {{k: os.environ.get(k) for k in keys}}}}) + "\\n")
            sys.exit(0 if "--dry-run" in argv else 9)
            """)
        # A dry run builds nothing: git would clone Invincible-agent for a build.
        _script(self.box.bin / "git", """
            #!/bin/sh
            echo "git $*" >> "$FAKE_LOG"
            exit 1
            """)

    def test_the_dry_run_checks_the_route_and_resolves_the_three_arms_and_opens_nothing(self):
        control, seen = start_control(self, (200, {"token": TOKEN}))
        run = subprocess.run(
            [BASH, str(PLAN), "--fixes-commit", FIXES],
            env=self.box.env(INVBENCH_METER_CONTROL=str(control), DEEPSEEK_API_KEY="sk-real-deepseek-key"),
            capture_output=True, text=True, timeout=180)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(seen, [])   # no run opened on the proxy
        self.assertIn("route checked", run.stderr)   # bench/meter.sh check
        self.assertFalse((self.box.root / "jobs").exists())
        self.assertNotIn("git ", self.box.calls())   # nothing built
        calls = read_jsonl(self.harbor_calls)
        self.assertEqual(len(calls), 3)
        for arm, call in zip(ARMS, calls):
            argv = call["argv"]
            self.assertEqual(argv[argv.index("--job-name") + 1], job(arm))
            self.assertEqual([argv[i + 1] for i, a in enumerate(argv) if a == "-i"], TASKS)
            self.assertEqual(argv[-3:], ["-k", "3", "--dry-run"])
            self.assertEqual(argv[argv.index("--n-concurrent") + 1], "4")
            self.assertEqual(argv[argv.index("-m") + 1], MODEL)
            self.assertIn("invbench.peak_gate:PeakGate", argv)
            self.assertEqual(argv[argv.index("--api-key-name") + 1], "INVBENCH_METER_TOKEN")
            self.assertTrue(any(a.endswith("compose/meter.yaml") for a in argv))
            # Through the proxy's route, with no token and no provider key.
            self.assertEqual(call["env"], {"INVBENCH_METER_TOKEN": "dry-run-placeholder", "DEEPSEEK_API_KEY": None})
            self.assertIn(f"--label heldout-{arm} {MODEL} --agent-ref {COMMITS[arm]} --concurrency 4", run.stderr)
        self.assertIn("dry run done", run.stderr)

    def test_a_job_that_exists_fails_the_dry_run(self):
        control, seen = start_control(self, (200, {"token": TOKEN}))
        (self.box.root / "jobs" / job("before")).mkdir(parents=True)
        run = subprocess.run([BASH, str(PLAN), "--fixes-commit", FIXES], env=self.box.env(INVBENCH_METER_CONTROL=str(control)),
                             capture_output=True, text=True, timeout=180)
        self.assertNotEqual(run.returncode, 0)
        self.assertIn(f"job {job('before')} already exists", run.stderr)
        self.assertEqual(seen, [])


@unittest.skipUnless(BASH and CURL, SKIP)
class PaidRunTest(unittest.TestCase):
    """--run: the plan's copy beside the real bench/meter.sh and a stand-in run.sh."""

    def setUp(self):
        self.box = Sandbox(self)
        self.rig = self.box.tmp / "rig"
        (self.rig / "plans").mkdir(parents=True)
        shutil.copy2(PLAN, self.rig / "plans" / PLAN.name)
        shutil.copy2(BENCH / "meter.sh", self.rig / "meter.sh")
        (self.rig / "invbench").symlink_to(BENCH / "invbench")
        self.run_calls = self.box.tmp / "run.jsonl"
        self.marker = self.box.tmp / "harbor"
        # A stand-in Harbor for a batch that runs a while: it stops at SIGTERM and says so.
        _script(self.rig / "harbor", f"""
            #!{sys.executable}
            import signal, sys, time
            marker = {str(self.marker)!r}
            def stop(*_):
                open(marker + ".terminated", "w").close()
                sys.exit(130)
            signal.signal(signal.SIGTERM, stop)
            open(marker + ".started", "w").close()
            end = time.time() + float(sys.argv[-1])
            while time.time() < end:
                time.sleep(0.05)
            """)
        keys = ["INVBENCH_METER", "INVBENCH_METER_TOKEN", "INVBENCH_JOB_CAP_USD", *SWITCHES]
        _script(self.rig / "run.sh", f"""
            #!{sys.executable}
            import json, os, subprocess, sys
            argv = sys.argv[1:]
            with open({str(self.run_calls)!r}, "a") as fh:
                fh.write(json.dumps({{"argv": argv, "env": {{k: os.environ.get(k) for k in {keys!r}}}}}) + "\\n")
            if "--dry-run" in argv:
                sys.exit(0)
            name = argv[argv.index("--job-name") + 1]
            job = os.path.join(os.environ["BENCH_ROOT"], "jobs", name)
            os.makedirs(job, exist_ok=True)
            with open(os.path.join(job, "result.json"), "w") as fh:
                fh.write("{{}}")
            if os.environ.get("FAKE_HARBOR_SECONDS"):
                # Like run.sh: Harbor as a child ("harbor run ..."), then what ran is recorded.
                rc = subprocess.call([sys.executable, {str(self.rig / "harbor")!r}, "run", "--job-name", name,
                                      os.environ["FAKE_HARBOR_SECONDS"]])
                open({str(self.marker)!r} + ".recorded", "w").close()
                sys.exit(rc)
            fail = os.environ.get("FAKE_FAIL_JOB")
            sys.exit(1 if fail and name.startswith(fail) else 0)
            """)

    def env(self, control: Path, **env: str) -> dict[str, str]:
        # A short poll, so bench/meter.sh's watch doesn't sleep its 30 s past a batch's end.
        return self.box.env(INVBENCH_METER_CONTROL=str(control), INVBENCH_METER_POLL_SEC="1", **env)

    def plan(self, *args: str, control: Path, **env: str) -> subprocess.CompletedProcess:
        return subprocess.run([BASH, str(self.rig / "plans" / PLAN.name), *args], env=self.env(control, **env),
                              capture_output=True, text=True, timeout=180)

    def paid(self, calls: list[dict]) -> list[dict]:
        return [c for c in calls if "--dry-run" not in c["argv"]]

    def test_the_arms_run_one_after_the_other_as_agreed(self):
        control, seen = start_control(self, (200, {"token": TOKEN}))
        # A token left in the caller's environment reaches no run: each batch gets its own run's.
        run = self.plan("--run", "--fixes-commit", FIXES, control=control, INVBENCH_METER_TOKEN="meter-" + "ef" * 24)
        self.assertEqual(run.returncode, 0, run.stderr)
        calls = read_jsonl(self.run_calls)
        self.assertEqual(len(calls), 6)
        dry, paid = calls[:3], calls[3:]
        for arm, d, p in zip(ARMS, dry, paid):
            # The dry run resolves the very job the paid run makes, through the proxy's route, with no token.
            self.assertEqual(d["argv"], ["invincible-agent", MODEL, "--job-name", job(arm), "--agent-ref", COMMITS[arm],
                                         "--concurrency", "4", *task_args(), "--dry-run", "--", "-k", "3"])
            self.assertEqual(d["env"], {"INVBENCH_METER": "1", "INVBENCH_METER_TOKEN": None, "INVBENCH_JOB_CAP_USD": "8",
                                        **SWITCHES})
            self.assertEqual(p["argv"], ["invincible-agent", MODEL, "--job-name", job(arm), "--agent-ref", COMMITS[arm],
                                         "--concurrency", "4", *task_args(), "--", "-k", "3"])
            self.assertEqual(p["env"], {"INVBENCH_METER": "1", "INVBENCH_METER_TOKEN": TOKEN, "INVBENCH_JOB_CAP_USD": "8",
                                        **SWITCHES})
        opened = [(s[0], s[2]) for s in seen if s[0] in ("POST", "DELETE")]
        self.assertEqual(opened, [step for arm in ARMS
                                  for step in (("POST", {"run": job(arm), "capUsd": 8, "upstreams": ["deepseek"]}), ("DELETE", None))])
        self.assertIn("plan done", run.stderr)

    def test_an_arm_that_fails_stops_the_plan_before_the_next(self):
        control, seen = start_control(self, (200, {"token": TOKEN}))
        run = self.plan("--run", "--fixes-commit", FIXES, control=control, FAKE_FAIL_JOB="heldout-before")
        self.assertEqual(run.returncode, 1, run.stderr)
        self.assertIn("the before arm ended with 1", run.stderr)
        self.assertEqual([c["argv"][3] for c in self.paid(read_jsonl(self.run_calls))], [job("before")])
        self.assertEqual([s[0] for s in seen if s[0] == "POST"], ["POST"])

    def test_one_arm_and_a_re_runs_labels(self):
        control, seen = start_control(self, (200, {"token": TOKEN}))
        # The gate arm alone needs no fixes commit.
        run = self.plan("--run", "--arm", "gate", "--label-suffix", "r2", control=control)
        self.assertEqual(run.returncode, 0, run.stderr)
        calls = read_jsonl(self.run_calls)
        self.assertEqual([(c["argv"][3], "--dry-run" in c["argv"]) for c in calls],
                         [(job("gate", "r2"), True), (job("gate", "r2"), False)])
        self.assertEqual([s[2]["run"] for s in seen if s[0] == "POST"], [job("gate", "r2")])

    def test_the_fixes_arm_alone_with_its_commit(self):
        control, seen = start_control(self, (200, {"token": TOKEN}))
        run = self.plan("--run", "--arm", "fixes", "--fixes-commit", FIXES, control=control)
        self.assertEqual(run.returncode, 0, run.stderr)
        paid = self.paid(read_jsonl(self.run_calls))
        self.assertEqual([(c["argv"][3], c["argv"][5]) for c in paid], [(job("fixes"), FIXES)])

    def test_bad_options_start_nothing(self):
        control, seen = start_control(self, (200, {"token": TOKEN}))
        for args, said in ((["--arm", "sideways"], "--arm is before, gate or fixes"),
                           (["--label-suffix", "r 2", "--fixes-commit", FIXES], "--label-suffix may use only"),
                           (["--cap", "100"], "unknown option: --cap"),
                           ([], "the fixes arm needs --fixes-commit"),
                           (["--arm", "fixes"], "the fixes arm needs --fixes-commit"),
                           (["--fixes-commit", "b524513"], "--fixes-commit takes a full 40-character commit hash"),
                           (["--fixes-commit", "G" * 40], "--fixes-commit takes a full 40-character commit hash")):
            run = self.plan(*args, control=control)
            self.assertEqual(run.returncode, 2, args)
            self.assertIn(said, run.stderr)
        self.assertEqual(read_jsonl(self.run_calls), [])
        self.assertEqual(seen, [])
        self.assertNotIn("docker run", self.box.calls())   # not even the route check

    def test_a_signal_stops_the_running_batch_and_starts_no_later_arm(self):
        control, seen = start_control(self, (200, {"token": TOKEN}))
        plan = subprocess.Popen([BASH, str(self.rig / "plans" / PLAN.name), "--run", "--fixes-commit", FIXES],
                                env=self.env(control, FAKE_HARBOR_SECONDS="60"),
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.addCleanup(lambda: plan.poll() is None and plan.kill())
        started = Path(str(self.marker) + ".started")
        deadline = time.time() + 60
        while not started.exists() and time.time() < deadline and plan.poll() is None:
            time.sleep(0.1)
        self.assertTrue(started.exists(), plan.stderr.read() if plan.poll() is not None else "no batch started")
        os.kill(plan.pid, signal.SIGTERM)
        _, err = plan.communicate(timeout=60)
        self.assertEqual(plan.returncode, 143, err)
        self.assertIn("SIGTERM to bench/meter.sh", err)
        self.assertTrue(Path(str(self.marker) + ".terminated").exists())   # Harbor cancelled the trials
        self.assertTrue(Path(str(self.marker) + ".recorded").exists())     # run.sh recorded what ran
        self.assertEqual([s[0] for s in seen if s[0] in ("POST", "DELETE")], ["POST", "DELETE"])   # closed
        self.assertEqual([c["argv"][3] for c in self.paid(read_jsonl(self.run_calls))], [job("before")])


if __name__ == "__main__":
    unittest.main()
