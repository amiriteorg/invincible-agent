"""bench/ia_readout.py, Invincible-agent's read-out of a job, on a made-up job (no benchmark content)."""

from __future__ import annotations

import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "ia_readout.py"


def final(status, *, turns=4, checks=None, tool_errors_by=None, files_not_parsing=None, counters=None):
    return {"type": "final", "status": status, "exit_code": 0 if status == "done" else 1, "summary": "…", "turns": turns,
            "usage": {"input_tokens": 1, "cache_read_tokens": 0, "cache_write_tokens": 0, "output_tokens": 1, "reasoning_tokens": 0},
            "cost_usd": 0.001, "cost_source": "table", "counters": counters or {}, "tool_errors_by": tool_errors_by or {},
            "checks": checks, "files_not_parsing": files_not_parsing, "elapsed_ms": 1000}


def make_trial(job: Path, name: str, *, reward, events, exception=None):
    trial = job / name
    (trial / "agent").mkdir(parents=True)
    result = {"task_name": name.split("__")[0], "trial_name": name,
              "verifier_result": None if reward is None else {"rewards": {"reward": reward}},
              "exception_info": None if exception is None else {"exception_type": exception}}
    (trial / "result.json").write_text(json.dumps(result), encoding="utf-8")
    lines = [json.dumps({"type": "start", "task": "made up"}), *(json.dumps(e) for e in events)]
    # A line that isn't JSON, as stderr noise would be: skipped.
    (trial / "agent" / "invincible-agent.jsonl").write_text("\n".join(lines[:1] + ["not json"] + lines[1:]) + "\n", encoding="utf-8")


def checks(passed, failed=(), unchecked=(), current=True):
    return {"passed": passed, "failed": list(failed), "unchecked": list(unchecked), "current": current}


class ReadoutTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.job = Path(self.tmp.name) / "demo-job"
        self.job.mkdir()
        make_trial(self.job, "alpha__1", reward=1.0, events=[final(
            "done", checks=checks(3), tool_errors_by={"bash:exit": 2}, files_not_parsing=[],
            counters={"tool_calls": 5, "gate_rounds": 1, "verify_calls": 1})])
        make_trial(self.job, "beta__1", reward=0.0, events=[final(
            "done", checks=checks(2), counters={"tool_calls": 7, "gate_rounds": 1, "verify_calls": 1})])
        make_trial(self.job, "gamma__1", reward=1.0, events=[final(
            "done", checks=checks(1, failed=["prints the total"]), tool_errors_by={"edit:no_match": 1, "bash:exit": 1},
            files_not_parsing=["tool.py"], counters={"tool_calls": 9, "gate_rounds": 3, "verify_calls": 2})])
        make_trial(self.job, "delta__1", reward=0.0, events=[final(
            "done", checks=checks(2, current=False), counters={"tool_calls": 4, "gate_rounds": 2, "verify_calls": 1})])
        make_trial(self.job, "epsilon__1", reward=0.0, events=[final(
            "max_turns", turns=200, counters={"tool_calls": 200})])
        # Cut off before its final line: no reward either.
        make_trial(self.job, "zeta__1", reward=None, exception="AgentTimeoutError",
                   events=[{"type": "usage", "turn": 1, "input_tokens": 1, "output_tokens": 1}])
        (self.job / "config.json").write_text("{}", encoding="utf-8")   # a job's own file: not a trial

    def run_script(self, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, "-I", str(SCRIPT), *args], capture_output=True, text=True, timeout=60)

    def snapshot(self) -> dict[str, str]:
        return {str(p.relative_to(self.job)): hashlib.sha256(p.read_bytes()).hexdigest()
                for p in sorted(self.job.rglob("*")) if p.is_file()}

    def test_each_trial_as_its_final_event_and_reward_give_it(self):
        before = self.snapshot()
        run = self.run_script(str(self.job), "--json")
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(self.snapshot(), before, "read-only: nothing in the job changed")
        [job] = json.loads(run.stdout)["jobs"]
        self.assertEqual(job["job"], "demo-job")
        rows = {t["trial"]: t for t in job["trials"]}
        self.assertEqual(sorted(rows), ["alpha__1", "beta__1", "delta__1", "epsilon__1", "gamma__1", "zeta__1"])
        self.assertEqual({k: (t["verdict"], t["status"], t["gate"]) for k, t in rows.items()}, {
            "alpha__1": ("pass", "done", "passed"),
            "beta__1": ("fail", "done", "passed"),
            "gamma__1": ("pass", "done", "failed"),
            "delta__1": ("fail", "done", "stale"),
            "epsilon__1": ("fail", "max_turns", "none"),
            "zeta__1": ("error", "no final event", "none"),
        })
        self.assertEqual(rows["gamma__1"]["checks"], {"passed": 1, "failed": 1, "unchecked": 0, "current": True})
        self.assertEqual(rows["gamma__1"]["tool_errors_by"], {"edit:no_match": 1, "bash:exit": 1})
        self.assertEqual(rows["gamma__1"]["files_not_parsing"], ["tool.py"])
        self.assertEqual((rows["gamma__1"]["gate_rounds"], rows["gamma__1"]["verify_calls"]), (3, 2))
        self.assertIsNone(rows["epsilon__1"]["checks"])
        self.assertIsNone(rows["zeta__1"]["turns"])

    def test_the_job_the_gate_against_the_reward_the_endings_and_the_totals(self):
        run = self.run_script(str(self.job), "--json")
        self.assertEqual(run.returncode, 0, run.stderr)
        [job] = json.loads(run.stdout)["jobs"]
        self.assertEqual((job["trials_count"], job["passed"]), (6, 2))
        self.assertEqual(job["gate_passed_verifier_failed"], ["beta__1"])
        self.assertEqual(job["gate_failed_verifier_passed"], ["gamma__1"])
        self.assertEqual(job["gate_against_reward"], {
            "passed": {"pass": 1, "fail": 1, "error": 0},
            "failed": {"pass": 1, "fail": 0, "error": 0},
            "stale": {"pass": 0, "fail": 1, "error": 0},
            "none": {"pass": 0, "fail": 1, "error": 1},
        })
        self.assertEqual(job["endings"], {"done": 4, "max_turns": 1, "no final event": 1})
        self.assertEqual(job["counter_totals"], {"gate_rounds": 7, "tool_calls": 225, "verify_calls": 5})
        self.assertEqual(job["tool_errors_totals"], {"bash:exit": 3, "edit:no_match": 1})
        self.assertEqual(job["trials_leaving_files_not_parsing"], ["gamma__1"])

    def test_the_markdown_says_the_same(self):
        run = self.run_script(str(self.job))
        self.assertEqual(run.returncode, 0, run.stderr)
        out = run.stdout
        self.assertIn("# demo-job", out)
        self.assertIn("6 trials: 2 passed, 3 failed, 1 with no reward", out)
        self.assertIn("| gamma__1 | pass | done | 4 | failed | 1 / 1 / 0 | 3 | 2 | bash:exit 1, edit:no_match 1 | tool.py |", out)
        self.assertIn("- **Gate passed, verifier failed:** beta__1", out)
        self.assertIn("- **Gate failed, verifier passed:** gamma__1", out)
        self.assertIn("| max_turns | 1 |", out)
        self.assertIn("| tool_calls | 225 |", out)

    def test_several_jobs_one_after_the_other_and_a_folder_that_isnt_one(self):
        other = Path(self.tmp.name) / "empty-job"
        other.mkdir()
        run = self.run_script(str(self.job), str(other), "--json")
        self.assertEqual(run.returncode, 0, run.stderr)
        jobs = json.loads(run.stdout)["jobs"]
        self.assertEqual([(j["job"], j["trials_count"]) for j in jobs], [("demo-job", 6), ("empty-job", 0)])
        missing = self.run_script(str(Path(self.tmp.name) / "nowhere"))
        self.assertEqual(missing.returncode, 2)
        self.assertIn("not a folder", missing.stderr)


if __name__ == "__main__":
    unittest.main()
