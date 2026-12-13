"""bench/plans/dev14-ab.sh, a quality fix's TB2 step, run for real in a sandbox.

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
PLAN = BENCH / "plans" / "dev14-ab.sh"
ORDER = BENCH / "datasets" / "terminal-bench-2.0.order"
SPLITS = BENCH / "splits" / "tb2-2.0.json"
HELDOUT_PLAN = BENCH / "plans" / "heldout-donegate.sh"
MODEL = "deepseek/deepseek-flash"
# Both commits are given on the day; any two full hashes stand in for them here.
COMMITS = {"base": "0123456789abcdef0123456789abcdef01234567",
           "after": "89abcdef0123456789abcdef0123456789abcdef"}
ARMS = ("base", "after")
LABEL = "some-fix"
TASKS = ["regex-log", "reshard-c4-data", "overfull-hbox", "chess-best-move", "llm-inference-batching-scheduler",
         "largest-eigenval", "count-dataset-tokens", "raman-fitting", "vulnerable-secret", "kv-store-grpc",
         "path-tracing-reverse", "pypi-server", "torch-tensor-parallelism", "mailman"]
SWITCHES = {"INVBENCH_BLOCK_BENCHMARK": "1", "INVBENCH_NONINTERACTIVE": "1", "INVBENCH_INSTALL_CACHE": "1",
            "INVBENCH_PEAK_HOLD": "1", "INVBENCH_BENCHMARK": "terminal-bench-2.0"}
COMMIT_ARGS = ["--label", LABEL, "--base-commit", COMMITS["base"], "--after-commit", COMMITS["after"]]


def job(arm: str, suffix: str = "") -> str:
    label = f"{LABEL}-{arm}" + (f"-{suffix}" if suffix else "")
    return f"{label}__invincible-agent__deepseek-deepseek-flash__named14"


def task_args() -> list[str]:
    return [a for t in TASKS for a in ("--task", t)]


def read_jsonl(path: Path) -> list[dict]:
    if not path.is_file():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]


def plan_tasks(path: Path) -> list[str]:
    """The TASKS=(...) array a plan script holds."""
    text = path.read_text(encoding="utf-8")
    body = text[text.index("TASKS=(") + len("TASKS=("):]
    return body[:body.index(")")].split()


class TasksTest(unittest.TestCase):
    def test_the_script_holds_these_tasks(self):
        self.assertEqual(plan_tasks(PLAN), TASKS)

    def test_they_are_the_9_dec_batches_development_tasks_and_none_is_held_out_or_off_limits(self):
        splits = json.loads(SPLITS.read_text(encoding="utf-8"))
        order = {line.strip() for line in ORDER.read_text(encoding="utf-8").splitlines()
                 if line.strip() and not line.startswith("#")}
        tasks = plan_tasks(PLAN)
        self.assertEqual(len(set(tasks)), 14)
        self.assertEqual([t for t in tasks if t not in order], [])
        self.assertEqual([t for t in tasks if t not in splits["dev"]], [])
        self.assertEqual([t for t in tasks if t in splits["heldout"]], [])
        self.assertEqual([t for t in tasks if t.startswith("dna-")], [])   # dna-assembly and dna-insert
        # The 9 Dec batches' 15 tasks less the held-out one: the same tasks, so the arms read beside those batches.
        nine_dec = plan_tasks(HELDOUT_PLAN)
        self.assertEqual(sorted(tasks), sorted(t for t in nine_dec if t not in splits["heldout"]))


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

    def test_the_dry_run_checks_the_route_and_resolves_both_arms_and_opens_nothing(self):
        control, seen = start_control(self, (200, {"token": TOKEN}))
        run = subprocess.run(
            [BASH, str(PLAN), *COMMIT_ARGS],
            env=self.box.env(INVBENCH_METER_CONTROL=str(control), DEEPSEEK_API_KEY="sk-real-deepseek-key"),
            capture_output=True, text=True, timeout=180)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(seen, [])   # no run opened on the proxy
        self.assertIn("route checked", run.stderr)   # bench/meter.sh check
        self.assertFalse((self.box.root / "jobs").exists())
        self.assertNotIn("git ", self.box.calls())   # nothing built
        calls = read_jsonl(self.harbor_calls)
        self.assertEqual(len(calls), 2)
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
            self.assertIn(f"--label {LABEL}-{arm} {MODEL} --agent-ref {COMMITS[arm]} --concurrency 4", run.stderr)
        self.assertIn("dry run done", run.stderr)

    def test_a_job_that_exists_fails_the_dry_run(self):
        control, seen = start_control(self, (200, {"token": TOKEN}))
        (self.box.root / "jobs" / job("base")).mkdir(parents=True)
        run = subprocess.run([BASH, str(PLAN), *COMMIT_ARGS], env=self.box.env(INVBENCH_METER_CONTROL=str(control)),
                             capture_output=True, text=True, timeout=180)
        self.assertNotEqual(run.returncode, 0)
        self.assertIn(f"job {job('base')} already exists", run.stderr)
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
        (self.rig / "splits").mkdir()
        shutil.copy2(SPLITS, self.rig / "splits" / SPLITS.name)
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
        run = self.plan("--run", *COMMIT_ARGS, control=control, INVBENCH_METER_TOKEN="meter-" + "ef" * 24)
        self.assertEqual(run.returncode, 0, run.stderr)
        calls = read_jsonl(self.run_calls)
        self.assertEqual(len(calls), 4)
        dry, paid = calls[:2], calls[2:]
        for arm, d, p in zip(ARMS, dry, paid):
            # The dry run resolves the very job the paid run makes, through the proxy's route, with no token.
            self.assertEqual(d["argv"], ["invincible-agent", MODEL, "--job-name", job(arm), "--agent-ref", COMMITS[arm],
                                         "--concurrency", "4", *task_args(), "--dry-run", "--", "-k", "3"])
            self.assertEqual(d["env"], {"INVBENCH_METER": "1", "INVBENCH_METER_TOKEN": None, "INVBENCH_JOB_CAP_USD": "4",
                                        **SWITCHES})
            self.assertEqual(p["argv"], ["invincible-agent", MODEL, "--job-name", job(arm), "--agent-ref", COMMITS[arm],
                                         "--concurrency", "4", *task_args(), "--", "-k", "3"])
            self.assertEqual(p["env"], {"INVBENCH_METER": "1", "INVBENCH_METER_TOKEN": TOKEN, "INVBENCH_JOB_CAP_USD": "4",
                                        **SWITCHES})
        opened = [(s[0], s[2]) for s in seen if s[0] in ("POST", "DELETE")]
        self.assertEqual(opened, [step for arm in ARMS
                                  for step in (("POST", {"run": job(arm), "capUsd": 4, "upstreams": ["deepseek"]}), ("DELETE", None))])
        self.assertIn("plan done", run.stderr)

    def test_an_arm_that_fails_stops_the_plan_before_the_next(self):
        control, seen = start_control(self, (200, {"token": TOKEN}))
        run = self.plan("--run", *COMMIT_ARGS, control=control, FAKE_FAIL_JOB=f"{LABEL}-base")
        self.assertEqual(run.returncode, 1, run.stderr)
        self.assertIn("the base arm ended with 1", run.stderr)
        self.assertEqual([c["argv"][3] for c in self.paid(read_jsonl(self.run_calls))], [job("base")])
        self.assertEqual([s[0] for s in seen if s[0] == "POST"], ["POST"])

    def test_one_arm_with_its_own_commit_and_a_re_runs_labels(self):
        control, seen = start_control(self, (200, {"token": TOKEN}))
        run = self.plan("--run", "--label", LABEL, "--arm", "after", "--after-commit", COMMITS["after"], "--label-suffix", "r2", control=control)
        self.assertEqual(run.returncode, 0, run.stderr)
        calls = read_jsonl(self.run_calls)
        self.assertEqual([(c["argv"][3], c["argv"][5], "--dry-run" in c["argv"]) for c in calls],
                         [(job("after", "r2"), COMMITS["after"], True), (job("after", "r2"), COMMITS["after"], False)])
        self.assertEqual([s[2]["run"] for s in seen if s[0] == "POST"], [job("after", "r2")])

    def test_bad_options_start_nothing(self):
        control, seen = start_control(self, (200, {"token": TOKEN}))
        base, after = COMMITS["base"], COMMITS["after"]
        lab = ["--label", LABEL]
        for args, said in ((["--arm", "sideways", *COMMIT_ARGS], "--arm is base or after"),
                           (["--label-suffix", "r 2", *COMMIT_ARGS], "--label-suffix may use only"),
                           (["--cap", "100"], "unknown option: --cap"),
                           (["--base-commit", base, "--after-commit", after], "--label takes the fix's label"),
                           (["--label", "Some Fix", "--base-commit", base, "--after-commit", after], "--label takes the fix's label"),
                           ([*lab], "the base arm needs --base-commit"),
                           ([*lab, "--base-commit", base], "the after arm needs --after-commit"),
                           ([*lab, "--arm", "after", "--base-commit", base], "the after arm needs --after-commit"),
                           ([*lab, "--base-commit", "ef28986", "--after-commit", after], "--base-commit takes a full 40-character commit hash"),
                           ([*lab, "--base-commit", base, "--after-commit", "G" * 40], "--after-commit takes a full 40-character commit hash"),
                           ([*lab, "--base-commit", base, "--after-commit", base], "are the same commit")):
            run = self.plan(*args, control=control)
            self.assertEqual(run.returncode, 2, args)
            self.assertIn(said, run.stderr)
        self.assertEqual(read_jsonl(self.run_calls), [])
        self.assertEqual(seen, [])
        self.assertNotIn("docker run", self.box.calls())   # not even the route check

    def test_a_named_task_ab_interleaves_its_arms_round_by_round_abba(self):
        control, seen = start_control(self, (200, {"token": TOKEN}))
        named = ["mteb-retrieve", "mteb-leaderboard"]
        run = self.plan("--run", *COMMIT_ARGS, "--tasks", ",".join(named), "--rounds", "3", control=control)
        self.assertEqual(run.returncode, 0, run.stderr)
        rjob = lambda arm, r: f"{LABEL}-{arm}-r{r}__invincible-agent__deepseek-deepseek-flash__named2"
        order = [("base", 1), ("after", 1), ("after", 2), ("base", 2), ("base", 3), ("after", 3)]
        args = [a for t in named for a in ("--task", t)]
        calls = read_jsonl(self.run_calls)
        # Each batch resolved first (every job name checked free), then the paid batches in ABBA order, one attempt each.
        self.assertEqual([(c["argv"][3], "--dry-run" in c["argv"]) for c in calls],
                         [(rjob(a, r), True) for a, r in order] + [(rjob(a, r), False) for a, r in order])
        for c, (arm, r) in zip(self.paid(calls), order):
            self.assertEqual(c["argv"], ["invincible-agent", MODEL, "--job-name", rjob(arm, r), "--agent-ref", COMMITS[arm],
                                         "--concurrency", "4", *args, "--", "-k", "1"])
            # Its share of $4 for 42 trials: 2 trials, $0.1905, rounded up to a cent.
            self.assertEqual(c["env"]["INVBENCH_JOB_CAP_USD"], "0.20")
        self.assertEqual([s[2]["run"] for s in seen if s[0] == "POST"], [rjob(a, r) for a, r in order])
        self.assertIn("plan done", run.stderr)

    def test_a_round_plan_resumes_at_a_round_in_that_rounds_order(self):
        control, seen = start_control(self, (200, {"token": TOKEN}))
        run = self.plan("--run", *COMMIT_ARGS, "--tasks", "mteb-retrieve", "--rounds", "3", "--from-round", "2", control=control)
        self.assertEqual(run.returncode, 0, run.stderr)
        rjob = lambda arm, r: f"{LABEL}-{arm}-r{r}__invincible-agent__deepseek-deepseek-flash__named1"
        self.assertEqual([c["argv"][3] for c in self.paid(read_jsonl(self.run_calls))],
                         [rjob("after", 2), rjob("base", 2), rjob("base", 3), rjob("after", 3)])

    def test_named_tasks_are_development_tasks_only_and_rounds_are_checked(self):
        control, seen = start_control(self, (200, {"token": TOKEN}))
        splits = json.loads(SPLITS.read_text(encoding="utf-8"))
        held = splits["heldout"][0]
        for args, said in ((["--tasks", held], f"--tasks takes development tasks only, each once: {held}"),
                           (["--tasks", "no-such-task"], "--tasks takes development tasks only, each once: no-such-task"),
                           (["--tasks", "mteb-retrieve,mteb-retrieve"], "(a task named twice)"),
                           (["--rounds", "0"], "--rounds takes a whole number from 1 to 99"),
                           (["--rounds", "2", "--from-round", "3"], "--from-round takes a round from 1 to --rounds (2)"),
                           (["--rounds", "2", "--arm", "after"], "--arm doesn't combine with --rounds")):
            run = self.plan(*COMMIT_ARGS, *args, control=control)
            self.assertEqual(run.returncode, 2, args)
            self.assertIn(said, run.stderr)
        self.assertEqual(read_jsonl(self.run_calls), [])
        self.assertEqual(seen, [])

    def test_a_signal_stops_the_running_batch_and_starts_no_later_arm(self):
        control, seen = start_control(self, (200, {"token": TOKEN}))
        plan = subprocess.Popen([BASH, str(self.rig / "plans" / PLAN.name), "--run", *COMMIT_ARGS],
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
        self.assertEqual([c["argv"][3] for c in self.paid(read_jsonl(self.run_calls))], [job("base")])


if __name__ == "__main__":
    unittest.main()
