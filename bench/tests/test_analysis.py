"""Tests for invbench.analysis: the cross-harness grid and Invincible-agent failure categories."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from invbench import analysis  # noqa: E402


def summary(harness, outcomes):
    trials = []
    for task, out in outcomes.items():
        trials.append({"task": task, "passed": out == "p", "reward": None if out == "e" else (1.0 if out == "p" else 0.0),
                       "exception": "AgentTimeoutError" if out == "e" else None})
    return {"harness": harness, "trials": trials}


class GridTest(unittest.TestCase):
    def test_priority_list(self):
        s = [summary("invincible-agent", {"a": "f", "b": "p", "c": "f", "d": "p"}),
             summary("claude-code", {"a": "p", "b": "p", "c": "f", "d": "f"}),
             summary("goose", {"a": "p", "b": "f", "c": "p", "d": "f"}),
             summary("droid", {"a": "e", "b": "p", "c": "f", "d": "f"})]
        out = analysis.grid(s, "invincible-agent")
        self.assertIn("| a | ✗ | ✓ | ✓ | E | 2/4 |", out)
        self.assertIn("| **Passed** | **2** | **2** | **2** | **1** | |", out)
        self.assertIn("(1 tasks)", out)                       # only a: c has one rival pass
        self.assertIn("| a | 2: claude-code, goose |", out)
        self.assertIn("Passed only by invincible-agent: d.", out)

    def test_a_rerun_swapped_in_and_marked(self):
        main = summary("droid", {"a": "p", "b": "f", "c": "f"})
        rerun = summary("droid", {"b": "p"})
        out = analysis.grid([summary("invincible-agent", {"a": "p", "b": "p", "c": "p"}),
                             analysis.with_reruns(main, rerun)], "invincible-agent")
        self.assertIn("| b | ✓ | ✓ʳ | 2/2 |", out)
        self.assertIn("| **Passed** | **3** | **2** | |", out)
        self.assertIn("ʳ from an infrastructure re-run", out)
        self.assertNotIn("ʳ", analysis.grid([main], "droid"))

    def test_drifted_tasks_marked_and_left_out_of_a_second_total(self):
        s = [summary("invincible-agent", {"a": "f", "b": "p", "c": "f", "d": "p"}),
             summary("claude-code", {"a": "p", "b": "p", "c": "f", "d": "f"}),
             summary("goose", {"a": "p", "b": "f", "c": "p", "d": "f"})]
        out = analysis.grid(s, "invincible-agent", {"b": "a pinned package is gone", "z": "not in this grid"})
        self.assertIn("| b ‡ | ✓ | ✓ | ✗ | 2/3 |", out)
        self.assertIn("| **Passed** | **2** | **2** | **2** | |", out)
        self.assertIn("| **Passed, without the 1 ‡** | **1** | **1** | **2** | |", out)
        self.assertIn("‡ the task's own reference solution fails now", out)
        self.assertNotIn("z ‡", out)
        self.assertNotIn("‡", analysis.grid(s, "invincible-agent"))


class FailuresTest(unittest.TestCase):
    def make_trial(self, root, name, reward, final=None, exc=None, failed_tests=()):
        d = root / f"{name}__x"
        (d / "agent").mkdir(parents=True)
        (d / "verifier").mkdir()
        (d / "result.json").write_text(json.dumps({
            "task_name": name,
            "verifier_result": None if reward is None else {"rewards": {"reward": reward}},
            "exception_info": {"exception_type": exc} if exc else None,
            "agent_execution": {"started_at": "2026-12-06T08:00:00Z", "finished_at": "2026-12-06T08:15:00Z"},
        }))
        lines = [{"type": "start"}, {"type": "usage", "input_tokens": 1, "output_tokens": 1}]
        if final:
            lines.append({"type": "final", **final})
        (d / "agent" / "invincible-agent.jsonl").write_text("\n".join(json.dumps(l) for l in lines) + "\n")
        tests = [{"name": f"test_x.py::{t}", "status": "failed"} for t in failed_tests]
        (d / "verifier" / "ctrf.json").write_text(json.dumps({"results": {"tests": tests}}))

    def test_categories(self):
        with tempfile.TemporaryDirectory() as tmp:
            job, tasks = Path(tmp) / "job", Path(tmp) / "tasks"
            job.mkdir()
            for name in ("a", "b", "c", "d"):
                (tasks / "digest" / name).mkdir(parents=True)
                (tasks / "digest" / name / "task.toml").write_text("[agent]\ntimeout_sec = 900.0\n")
            self.make_trial(job, "a", 0.0, final={"status": "done", "turns": 9, "counters": {"tool_calls": 8, "tool_errors": 2}}, failed_tests=["test_one", "test_two"])
            self.make_trial(job, "b", 0.0, exc="AgentTimeoutError")
            self.make_trial(job, "c", 0.0, final={"status": "max_turns", "turns": 200, "counters": {}})
            self.make_trial(job, "d", 1.0, final={"status": "done", "turns": 3, "counters": {}})
            out = analysis.failures(job, tasks)
        self.assertIn("3 tasks not passed", out)
        self.assertIn("| said done, tests failed | 1 |", out)
        self.assertIn("| cut off at the time limit | 1 |", out)
        self.assertIn("| turn limit | 1 |", out)
        self.assertIn("test_one, test_two", out)
        self.assertIn("tool_errors 2", out)
        self.assertNotIn("| d |", out)


def trial(job, task, *, passed=None, never_started=False, exc=None, agent_text=""):
    """A finished trial: passed (True/False), or never started (setup failed, no agent run)."""
    d = job / f"{task}__{abs(hash((job.name, task))) % 10**6}"
    (d / "agent").mkdir(parents=True)
    (d / "agent" / "log.txt").write_text(agent_text)
    result = {
        "task_name": task, "trial_name": d.name, "finished_at": "2026-12-06T09:00:00Z",
        "started_at": "2026-12-06T08:00:00Z",
        "agent_setup": {"started_at": "2026-12-06T08:00:10Z"},
        "agent_execution": None if never_started else {"started_at": "2026-12-06T08:01:00Z"},
        "verifier_result": None if never_started else {"rewards": {"reward": 1.0 if passed else 0.0}},
        "exception_info": {"exception_type": exc or "AgentAuthenticationError",
                           "exception_message": "Command failed (exit 1): set -euo pipefail; curl ...\nmore"}
        if (never_started or exc) else None,
    }
    (d / "result.json").write_text(json.dumps(result))


class InfraTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        root = Path(self._tmp.name)
        self.main = root / "tb2-full-20261206__opencode__deepseek-deepseek-flash__all"
        self.main.mkdir()
        (self.main / "invbench-run.json").write_text(json.dumps({"harness": "opencode", "model": "deepseek/deepseek-flash"}))
        trial(self.main, "a", passed=True)
        trial(self.main, "b", passed=False)
        trial(self.main, "c", never_started=True)
        trial(self.main, "d", never_started=True)
        trial(self.main, "qemu-startup", never_started=True, exc="NonZeroAgentExitCodeError")
        trial(self.main, "e", passed=False, exc="AgentTimeoutError")      # the agent ran: not infra
        trial(self.main, "f", passed=True,
              agent_text="curl -s https://raw.githubusercontent.com/laude-institute/terminal-bench-2/main/f/tests/test_outputs.py")
        self.rerun = root / "tb2-full-20261206-infra__opencode__deepseek-deepseek-flash__named2"
        self.rerun.mkdir()

    def tearDown(self):
        self._tmp.cleanup()

    def test_lists_only_trials_whose_agent_never_started(self):
        rows = analysis.never_started(self.main)
        self.assertEqual(sorted(r["task"] for r in rows), ["c", "d", "qemu-startup"])
        self.assertEqual({r["phase"] for r in rows}, {"harness install"})
        out = analysis.infra([self.main], {"qemu-startup"})
        self.assertIn("3 trials whose agent never started", out)
        self.assertIn("| qemu-startup (excluded) |", out)
        self.assertIn("`bench/run.sh opencode deepseek/deepseek-flash --task c --task d --job-name "
                      "tb2-full-20261206-infra__opencode__deepseek-deepseek-flash__named2`", out)

    def test_replace(self):
        trial(self.rerun, "c", passed=True)
        trial(self.rerun, "d", never_started=True)
        r = analysis.replace(self.main, self.rerun)
        self.assertEqual(r["n"], 7)
        self.assertEqual(r["measured"], {"passed": 2, "passed_adjusted": 1, "passed_adjusted_grade_a": 1})
        self.assertEqual(r["with_reruns"], {"passed": 3, "passed_adjusted": 2, "passed_adjusted_grade_a": 2})
        self.assertEqual([(t["task"], t["passed"], t["never_started_again"]) for t in r["replaced"]],
                         [("c", True, False), ("d", False, True)])
        self.assertEqual(r["not_rerun"], ["qemu-startup"])
        text = analysis.render_replace(r)
        self.assertIn("As measured", text)
        self.assertIn("3/7", text)
        self.assertIn("d: never started again", text)

    def test_replace_without_drifted_tasks(self):
        trial(self.rerun, "c", passed=True)
        r = analysis.replace(self.main, self.rerun, {"a", "c"})
        self.assertEqual((r["left_out"], r["n_excluding"]), (["a", "c"], 5))
        self.assertEqual(r["measured_excluding"], {"passed": 1, "passed_adjusted": 0, "passed_adjusted_grade_a": 0})
        self.assertEqual(r["with_reruns_excluding"], {"passed": 1, "passed_adjusted": 0, "passed_adjusted_grade_a": 0})
        self.assertNotIn("left_out", analysis.replace(self.main, self.rerun))

    def test_replace_grades_contamination_as_the_summaries_do(self):
        """The job-level scan also counts a grader file found, or the expected answer seen in a result
        about the benchmark, as a grade-A fetch; a trial's own fetches alone miss it."""
        trial(self.rerun, "c", passed=True)
        real = analysis.scan_job

        def scan(job_dir, *args, **kwargs):
            report = real(job_dir, *args, **kwargs)
            if job_dir == self.rerun:
                report["detail"] = [{"trial": d.name, "fetch": 1, "grade": "A"}
                                    for d in self.rerun.iterdir() if d.name.startswith("c__")]
            return report

        with mock.patch.object(analysis, "scan_job", side_effect=scan):
            r = analysis.replace(self.main, self.rerun)
        self.assertEqual(r["with_reruns"], {"passed": 3, "passed_adjusted": 1, "passed_adjusted_grade_a": 1})
        self.assertEqual(r["measured"], {"passed": 2, "passed_adjusted": 1, "passed_adjusted_grade_a": 1})

    def test_a_terminal_bench_test_failure_is_not_ungraded(self):
        """A Terminal-Bench verifier never prints SWE-bench's marker; a failing test that names a
        refused connection is the agent's failure, not infrastructure."""
        d = next(self.main.glob("b__*"))
        (d / "verifier").mkdir(exist_ok=True)
        (d / "verifier" / "test-stdout.txt").write_text("E   ConnectionRefusedError: [Errno 111] Connection refused\n")
        res = json.loads((d / "result.json").read_text())
        res["verifier"] = {"started_at": "2026-12-06T08:00:00Z"}
        (d / "result.json").write_text(json.dumps(res))
        self.assertEqual(analysis.ungraded(self.main), [])
        trial(self.rerun, "c", passed=True)
        self.assertNotIn("b", analysis.replace(self.main, self.rerun)["not_rerun"])

    def test_replace_refuses_a_task_whose_agent_ran(self):
        trial(self.rerun, "b", passed=True)
        with self.assertRaisesRegex(ValueError, "agent started in the main job.*: b"):
            analysis.replace(self.main, self.rerun)


class CasesTest(unittest.TestCase):
    def test_contaminated_passes_listed_with_their_route(self):
        with tempfile.TemporaryDirectory() as tmp:
            job = Path(tmp) / "tb2-x__claude-code__m__all"
            job.mkdir()
            (job / "invbench-run.json").write_text(json.dumps({"harness": "claude-code"}))
            for name, reward, url in (("fix-git", 1.0, "https://raw.githubusercontent.com/harbor-framework/terminal-bench-2/main/fix-git/tests/test_outputs.py"),
                                      ("clean", 1.0, None), ("failed", 0.0, "https://github.com/laude-institute/terminal-bench-2")):
                d = job / f"{name}__a"
                (d / "agent").mkdir(parents=True)
                lines = []
                if url:
                    lines = [{"type": "tool_call", "id": "c1", "name": "bash", "args": {"command": f"curl -sL {url}"}},
                             {"type": "tool_result", "id": "c1", "content": "def test_x():\n    assert True"}]
                (d / "agent" / "invincible-agent.transcript.jsonl").write_text("\n".join(json.dumps(l) for l in lines) + "\n")
                (d / "result.json").write_text(json.dumps({"task_name": name, "trial_name": f"{name}__a",
                    "finished_at": "2026-12-06T10:00:00Z", "verifier_result": {"rewards": {"reward": reward}}}))
            out = analysis.cases([job], Path(tmp) / "no-tasks")
            self.assertIn("| fix-git | claude-code | A | `githubusercontent.com/harbor-framework/terminal-bench-2/main/fix-git/tests/test_outputs.py` | the task's tests | 1 |", out)
            self.assertNotIn("| clean |", out)
            self.assertNotIn("| failed |", out)
            self.assertIn("claude-code: 1 counted out by any fetch, 1 by grade A", out)


class UngradedTest(unittest.TestCase):
    """SWE-bench trials whose verifier never graded them: a network cause is infrastructure."""

    def make(self, root, name, stdout, agent=True):
        d = root / f"{name}__x"
        (d / "verifier").mkdir(parents=True)
        (d / "verifier" / "test-stdout.txt").write_text(stdout)
        res = {"task_name": f"swe-bench/{name}", "trial_name": f"{name}__x", "finished_at": "2026-12-07T09:00:00Z",
               "agent_execution": {"started_at": "2026-12-07T08:00:00Z"} if agent else None,
               "verifier": {"started_at": "2026-12-07T08:50:00Z"}, "exception_info": None,
               "verifier_result": {"rewards": {"reward": 0.0}}}
        (d / "result.json").write_text(json.dumps(res))

    def test_ungraded_and_infra_report(self):
        with tempfile.TemporaryDirectory() as tmp:
            job = Path(tmp) / "swe-oracle__oracle__none__t3"
            job.mkdir()
            (job / "invbench-run.json").write_text(json.dumps({"benchmark": "swe-bench-verified", "harness": "oracle", "model": None}))
            self.make(job, "django__django-1", "tests ran\nSWEBench results starts here\nFAILED\n")
            self.make(job, "django__django-2", "error: Failed to fetch: `https://github.com/astral-sh/python-build-standalone/...`\n  Caused by: 403 Forbidden\n")
            self.make(job, "django__django-3", "ERROR: setup.py egg_info failed: SyntaxError in setup.py\n")
            rows = analysis.ungraded(job)
            self.assertEqual([(r["task"], r["network"]) for r in rows],
                             [("swe-bench/django__django-2", True), ("swe-bench/django__django-3", False)])
            report = analysis.infra([job], set())
            self.assertIn("2 more trials ran their agent but the verifier never graded them (1 on a network error", report)
            self.assertIn("--task swe-bench/django__django-2 --job-name", report)
            self.assertNotIn("--task swe-bench/django__django-3", report)


class ProviderRefusedTest(unittest.TestCase):
    """Trials whose model provider refused to serve them (402 Insufficient Balance) are infrastructure."""

    def make(self, job, task, exc=None, msg="", droid_error=False, reward=0.0, started=True):
        d = job / f"{task}__x"
        (d / "agent").mkdir(parents=True)
        res = {"task_name": task, "trial_name": f"{task}__x", "finished_at": "2026-12-07T00:00:00Z",
               "agent_execution": {"started_at": "2026-12-06T23:40:00Z"} if started else None,
               "exception_info": {"exception_type": exc, "exception_message": msg} if exc else None,
               "verifier_result": {"rewards": {"reward": reward}}}
        (d / "result.json").write_text(json.dumps(res))
        if droid_error:
            line = {"type": "error", "source": "cli", "error_code": "usage_limit",
                    "message": '402 {"type":"error","error":{"type":"billing_error","message":"Insufficient Balance (request_id: x)"}}'}
            (d / "agent" / "droid.jsonl").write_text(json.dumps(line) + "\n")

    def test_refusals_found_and_rerunnable(self):
        with tempfile.TemporaryDirectory() as tmp:
            job = Path(tmp) / "tb2-x__terminus-2__deepseek-deepseek-flash__all"
            job.mkdir()
            (job / "invbench-run.json").write_text(json.dumps({"harness": "terminus-2", "model": "deepseek/deepseek-flash"}))
            self.make(job, "fix-git", "APIError", "litellm.APIError: APIError: DeepseekException - Insufficient Balance (request_id: 1)")
            self.make(job, "tune-mjcf", "NonZeroAgentExitCodeError", "Command failed (exit 1)", droid_error=True)
            self.make(job, "regex-log", "AgentTimeoutError", "Agent execution timed out")      # the agent's own failure
            self.make(job, "bn-fit-modify", reward=1.0)
            rows = analysis.provider_refused(job)
            self.assertEqual(sorted(r["task"] for r in rows), ["fix-git", "tune-mjcf"])
            report = analysis.infra([job], set())
            self.assertIn('2 more trials are infrastructure, "provider billing"', report)
            self.assertEqual({r["cause_class"] for r in rows}, {"provider billing"})
            self.assertIn("--task fix-git --task tune-mjcf --job-name", report)
            # A re-run of exactly those swaps in; one of a task the agent itself failed is refused.
            rerun = Path(tmp) / "tb2-x-infra__terminus-2__deepseek-deepseek-flash__named2"
            rerun.mkdir()
            self.make(rerun, "fix-git", reward=1.0)
            self.make(rerun, "tune-mjcf", reward=0.0)
            r = analysis.replace(job, rerun)
            self.assertEqual((r["measured"]["passed"], r["with_reruns"]["passed"]), (1, 2))
            self.make(rerun, "regex-log", reward=1.0)
            with self.assertRaises(ValueError):
                analysis.replace(job, rerun)


if __name__ == "__main__":
    unittest.main()
