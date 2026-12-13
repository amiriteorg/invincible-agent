"""bench/plans/effort_rule.py, the effort-low plan's rule, set before either step runs.

Its constants as pre-registered; its numbers on made-up runs; the 9 Dec traps results it must stop at the screen (the
A/A: no saving; thinking off: successes lost past the margin, the prior result); reading a traps results.json and two
Harbor job folders; and its command line's exit codes.
"""

from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

BENCH = Path(__file__).resolve().parents[1]
RULE = BENCH / "plans" / "effort_rule.py"
FIXTURES = Path(__file__).resolve().parent / "fixtures"

_spec = importlib.util.spec_from_file_location("effort_rule", RULE)
assert _spec and _spec.loader
rule = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(rule)


def paired(units: int, before: list[tuple[bool, float]], after: list[tuple[bool, float]]) -> dict:
    """`units` units, each with the same runs in each arm."""
    return {f"u{i:02d}": {"before": list(before), "after": list(after)} for i in range(units)}


class ConstantsTest(unittest.TestCase):
    def test_the_rule_is_the_pre_registered_one(self):
        # Changing any of these changes the rule after the fact: bench/plans/README.md holds them, set before any run.
        self.assertEqual(rule.SEED, 20261210)
        self.assertEqual(rule.RESAMPLES, 10_000)
        self.assertEqual(rule.QUANTILE, 0.10)
        self.assertEqual(rule.RULES, {"traps": {"cost_point": 0.90, "cost_upper": None, "margin": 3},
                                      "tb2": {"cost_point": 0.85, "cost_upper": 1.0, "margin": 2}})

    def test_a_bound_is_the_value_at_its_rank(self):
        self.assertEqual(rule.rank([5, 1, 3, 2, 4], 0.10), 1)   # rank floor(0.1 * 4) = 0
        self.assertEqual(rule.rank([5, 1, 3, 2, 4], 0.90), 4)   # rank floor(0.9 * 4) = 3
        self.assertEqual(rule.rank(list(range(10_000)), 0.10), 999)


class DecideTest(unittest.TestCase):
    def test_the_same_runs_give_the_same_verdict(self):
        runs = paired(14, [(True, 0.03), (False, 0.05), (True, 0.02)], [(True, 0.02), (True, 0.04), (False, 0.02)])
        self.assertEqual(rule.decide(runs, "tb2", "before", "after"), rule.decide(runs, "tb2", "before", "after"))

    def test_a_cheaper_arm_that_loses_nothing_holds(self):
        runs = paired(14, [(True, 0.030)] * 3, [(True, 0.021)] * 3)
        v = rule.decide(runs, "tb2", "before", "after")
        self.assertEqual((v["D"], v["D_lower"], v["R"], v["R_upper"]), (0, 0, 0.7, 0.7))
        self.assertTrue(v["cost_down"] and v["not_worse"] and v["holds"])
        self.assertEqual((v["runs"], v["successes"]), ({"before": 42, "after": 42}, {"before": 42, "after": 42}))

    def test_no_saving_doesnt_hold(self):
        v = rule.decide(paired(14, [(True, 0.03)] * 3, [(True, 0.03)] * 3), "tb2", "before", "after")
        self.assertEqual((v["R"], v["cost_down"], v["not_worse"], v["holds"]), (1.0, False, True, False))

    def test_a_saving_the_bootstrap_cant_show_doesnt_hold(self):
        # 15% cheaper on the whole, but all of it in one task of 14: its upper bound reaches 1.
        runs = paired(13, [(True, 0.01)] * 3, [(True, 0.01)] * 3)
        runs["big"] = {"before": [(True, 0.10)] * 3, "after": [(True, 0.10 - 0.0675)] * 3}
        v = rule.decide(runs, "tb2", "before", "after")
        self.assertLessEqual(v["R"], 0.85)
        self.assertGreaterEqual(v["R_upper"], 1.0)
        self.assertFalse(v["cost_down"])

    def test_a_loss_past_the_margin_doesnt_hold(self):
        runs = paired(10, [(True, 0.03)] * 3, [(True, 0.02)] * 3)
        runs.update({f"lost{i}": {"before": [(True, 0.03)] * 3, "after": [(False, 0.02)] + [(True, 0.02)] * 2} for i in range(4)})
        v = rule.decide(runs, "tb2", "before", "after")
        self.assertEqual(v["D"], -4)
        self.assertLess(v["D_lower"], -2)
        self.assertTrue(v["cost_down"])
        self.assertFalse(v["not_worse"] or v["holds"])

    def test_an_unpaired_unit_is_refused(self):
        runs = paired(3, [(True, 0.03)], [(True, 0.02)])
        runs["alone"] = {"before": [(True, 0.03)]}
        with self.assertRaisesRegex(ValueError, "unit alone has no runs in the after arm"):
            rule.decide(runs, "tb2", "before", "after")


class PriorResultsTest(unittest.TestCase):
    """The 9 Dec traps results (bench/tests/fixtures): the screen stops both."""

    def test_thinking_off_is_stopped_for_the_successes_it_lost(self):
        runs, unpriced = rule.traps_runs(FIXTURES / "traps-thinking-off-20261209.json")
        v = rule.decide(runs, "traps", "before", "after")
        self.assertEqual(unpriced, [])
        self.assertEqual((v["units"], v["successes"]), (17, {"before": 48, "after": 43}))
        self.assertEqual(v["D"], -5)
        self.assertLess(v["D_lower"], -3)
        self.assertTrue(v["cost_down"])   # it was cheaper: 0.83 of the before arm
        self.assertFalse(v["not_worse"] or v["holds"])

    def test_the_a_a_is_stopped_for_saving_nothing(self):
        runs, _ = rule.traps_runs(FIXTURES / "traps-aa-20261209.json")
        v = rule.decide(runs, "traps", "before", "after")
        self.assertEqual((v["units"], v["D"]), (15, 0))
        self.assertTrue(v["not_worse"])
        self.assertFalse(v["cost_down"] or v["holds"])


class ReadTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def trial(self, job: str, name: str, reward=None, events: list[dict] | None = None) -> None:
        d = self.root / job / name
        (d / "agent").mkdir(parents=True)
        result = {"verifier_result": {"rewards": {"reward": reward}}} if reward is not None else {"exception_info": {"exception_type": "AgentTimeoutError"}}
        (d / "result.json").write_text(json.dumps(result))
        if events is not None:
            (d / "agent" / "invincible-agent.jsonl").write_text("".join(json.dumps(e) + "\n" for e in events))

    def test_two_job_folders_paired_by_task(self):
        self.trial("base", "task-a__1", 1.0, [{"type": "usage", "cost_usd": 0.01}, {"type": "final", "cost_usd": 0.03}])
        self.trial("base", "task-b__1", 0.0, [{"type": "usage", "cost_usd": 0.02}, {"type": "usage", "cost_usd": 0.005}])
        self.trial("low", "task-a__2", 1.0, [{"type": "final", "cost_usd": 0.02}])
        self.trial("low", "task-b__2", None, [])   # an error, with no cost at all
        runs, unpriced = rule.tb2_runs(self.root / "base", self.root / "low")
        self.assertEqual(runs, {"task-a": {"base": [(True, 0.03)], "low": [(True, 0.02)]},
                                "task-b": {"base": [(False, 0.025)], "low": [(False, 0.0)]}})
        self.assertEqual(unpriced, ["low task-b__2"])

    def test_the_command_line(self):
        cmd = [sys.executable, "-I", str(RULE)]
        stopped = subprocess.run([*cmd, "traps", str(FIXTURES / "traps-thinking-off-20261209.json")], capture_output=True, text=True, timeout=120)
        self.assertEqual(stopped.returncode, 1, stopped.stderr)
        self.assertIn("successes D = -5", stopped.stdout)
        self.assertIn("seed 20261210", stopped.stdout)
        self.assertIn("the rule doesn't hold", stopped.stdout)
        for arm, cost in (("base", 0.03), ("low", 0.02)):
            for task in range(14):
                for k in range(3):
                    self.trial(arm, f"t{task:02d}__{k}", 1.0, [{"type": "final", "cost_usd": cost}])
        held = subprocess.run([*cmd, "tb2", str(self.root / "base"), str(self.root / "low"), "--json"], capture_output=True, text=True, timeout=120)
        self.assertEqual(held.returncode, 0, held.stderr)
        verdict = json.loads(held.stdout)
        self.assertEqual((verdict["holds"], verdict["R"], verdict["units"]), (True, 0.6667, 14))
        missing = subprocess.run([*cmd, "tb2", str(self.root / "nowhere"), str(self.root / "low")], capture_output=True, text=True, timeout=120)
        self.assertEqual(missing.returncode, 2)
        self.assertIn("is not a folder", missing.stderr)


class NeverStartedTest(unittest.TestCase):
    """As quality_rule.py's step 2 (#155): a TB2 trial whose agent never started measured nothing, so step 2 has no
    verdict (exit 3) until it is run again, never one that counts it as a failed trial that cost $0. Harbor leaves such
    a trial when the container or the agent's setup fails: there is no agent log, which the adapter opens as the agent
    starts. On 12 Dec 2026, 33 of the 84 trials of a quality step 2 timed out in agent setup (AgentSetupTimeoutError)."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def started(self, arm: str, name: str, reward, cost, exception: str | None = None) -> None:
        d = self.root / arm / name
        (d / "agent").mkdir(parents=True, exist_ok=True)
        result: dict = {"verifier_result": {"rewards": {"reward": reward}} if reward is not None else None}
        if exception:
            result["exception_info"] = {"exception_type": exception}
        (d / "result.json").write_text(json.dumps(result))
        (d / "agent" / "invincible-agent.jsonl").write_text(json.dumps({"type": "final", "cost_usd": cost}) + "\n" if cost is not None else "")

    def never_started(self, arm: str, name: str) -> None:
        d = self.root / arm / name
        (d / "agent" / "setup").mkdir(parents=True)   # all Harbor leaves of an agent whose setup timed out
        (d / "result.json").write_text(json.dumps({"verifier_result": None, "exception_info": {"exception_type": "AgentSetupTimeoutError"}}))

    def jobs(self, never: set[str]) -> None:
        """Both arms, 14 tasks x 3, every trial passing (base $0.03, low $0.02); the low trials named in `never` never
        started. Without them the low arm holds: cheaper, no pass lost."""
        for arm, cost in (("base", 0.03), ("low", 0.02)):
            for task in range(14):
                for k in range(3):
                    name = f"t{task:02d}__{k}"
                    if arm == "low" and name in never:
                        self.never_started(arm, name)
                    else:
                        self.started(arm, name, 1.0, cost)

    def run_rule(self) -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, "-I", str(RULE), "tb2", str(self.root / "base"), str(self.root / "low"), "--json"],
                              capture_output=True, text=True, timeout=120)

    def test_a_trial_that_never_started_voids_step_2(self):
        # Counted as failed and free, these two lose the low arm 2 passes and make it cheaper still: before this check the
        # rule read that as "doesn't hold" (D's lower bound -4), a verdict on trials that never ran.
        self.jobs({"t00__0", "t05__2"})
        void = self.run_rule()
        self.assertEqual(void.returncode, 3, void.stdout + void.stderr)
        self.assertEqual(void.stdout, "", "no verdict")
        self.assertIn("never started", void.stderr)
        for name in ("low t00__0 (AgentSetupTimeoutError)", "low t05__2 (AgentSetupTimeoutError)"):
            self.assertIn(name, void.stderr)

    def test_an_agent_that_started_and_failed_still_counts_as_a_failed_trial(self):
        # The agent started (its log is there, empty: it ended before any model call): the rule's error, not a void.
        self.jobs(set())
        self.started("low", "t00__0", None, None, "NonZeroAgentExitCodeError")
        judged = self.run_rule()
        self.assertIn(judged.returncode, (0, 1), judged.stderr)
        verdict = json.loads(judged.stdout)
        self.assertEqual((verdict["successes"]["low"], verdict["runs"]["low"]), (41, 42))
        self.assertEqual(verdict["unpriced"], ["low t00__0"])


if __name__ == "__main__":
    unittest.main()
