"""bench/plans/quality_rule.py, the rule for the next round's quality fixes, set before any of their runs.

Its constants as pre-registered; its numbers on made-up runs; the 9 Dec traps A/Bs it must judge as the record did
(fixes 1-3 go on; fix 4 and thinking off stop; the A/A changes nothing and so goes on); reading two Harbor job folders;
and its command line's exit codes.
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
RULE = BENCH / "plans" / "quality_rule.py"
FIXTURES = Path(__file__).resolve().parent / "fixtures"

_spec = importlib.util.spec_from_file_location("quality_rule", RULE)
assert _spec and _spec.loader
rule = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(rule)


def paired(units: int, before: list[tuple[bool, float]], after: list[tuple[bool, float]]) -> dict:
    return {f"u{i:02d}": {"before": list(before), "after": list(after)} for i in range(units)}


class ConstantsTest(unittest.TestCase):
    def test_the_rule_is_the_pre_registered_one(self):
        # Changing any of these changes the rule after the fact: bench/plans/README.md holds them, set before any run.
        self.assertEqual((rule.SEED, rule.RESAMPLES, rule.QUANTILE), (20261210, 10_000, 0.10))
        self.assertEqual((rule.TRAPS_COST, rule.TB2_MARGIN, rule.TB2_COST_PER_PASS), (1.10, 2, 1.10))
        self.assertEqual((rule.NAMED_GAIN, rule.NAMED_TASK_LOSS), (7, 2))


class DecideTest(unittest.TestCase):
    def test_traps_no_fewer_successes_at_a_little_more_cost_holds(self):
        v = rule.decide(paired(17, [(True, 0.010)] * 3, [(True, 0.011)] * 3), "traps", "before", "after")
        self.assertEqual((v["D"], v["R"], v["holds"]), (0, 1.1, True))

    def test_traps_one_success_fewer_doesnt_hold(self):
        runs = paired(16, [(True, 0.010)] * 3, [(True, 0.010)] * 3)
        runs["lost"] = {"before": [(True, 0.01)] * 3, "after": [(False, 0.01)] + [(True, 0.01)] * 2}
        v = rule.decide(runs, "traps", "before", "after")
        self.assertEqual((v["D"], v["successes_ok"], v["holds"]), (-1, False, False))

    def test_traps_more_than_ten_percent_dearer_doesnt_hold(self):
        v = rule.decide(paired(17, [(True, 0.010)] * 3, [(True, 0.0112)] * 3), "traps", "before", "after")
        self.assertEqual((v["successes_ok"], v["cost_ok"], v["holds"]), (True, False, False))

    def test_tb2_within_the_margin_at_the_same_cost_per_pass_holds(self):
        runs = paired(13, [(True, 0.03)] * 3, [(True, 0.03)] * 3)
        runs["one"] = {"before": [(True, 0.03)] * 3, "after": [(False, 0.03)] + [(True, 0.03)] * 2}
        v = rule.decide(runs, "tb2", "before", "after")
        self.assertEqual(v["D"], -1)
        self.assertGreaterEqual(v["D_lower"], -2)
        self.assertLessEqual(v["cost_per_pass_ratio"], 1.10)
        self.assertTrue(v["holds"])

    def test_tb2_a_loss_past_the_margin_doesnt_hold(self):
        runs = paired(10, [(True, 0.03)] * 3, [(True, 0.03)] * 3)
        runs.update({f"lost{i}": {"before": [(True, 0.03)] * 3, "after": [(False, 0.03)] + [(True, 0.03)] * 2} for i in range(4)})
        v = rule.decide(runs, "tb2", "before", "after")
        self.assertLess(v["D_lower"], -2)
        self.assertFalse(v["holds"])

    def test_tb2_cost_per_pass_counts_the_passes(self):
        # The same total cost, a pass fewer in each of three tasks: 42 / 39 = 1.077 more a pass.
        runs = paired(11, [(True, 0.03)] * 3, [(True, 0.03)] * 3)
        runs.update({f"t{i}": {"before": [(True, 0.03)] * 3, "after": [(False, 0.03)] + [(True, 0.03)] * 2} for i in range(3)})
        self.assertAlmostEqual(rule.decide(runs, "tb2", "before", "after")["cost_per_pass_ratio"], round(42 / 39, 4))

    def test_an_unpaired_unit_is_refused(self):
        runs = paired(3, [(True, 0.03)], [(True, 0.02)])
        runs["alone"] = {"before": [(True, 0.03)]}
        with self.assertRaisesRegex(ValueError, "unit alone has no runs in the after arm"):
            rule.decide(runs, "traps", "before", "after")


class RecordTest(unittest.TestCase):
    """The 9 Dec traps A/Bs (bench/tests/fixtures), as step 1 would have judged them."""

    def verdict(self, name: str) -> dict:
        runs, unpriced = rule.effort_rule.traps_runs(FIXTURES / name)
        self.assertEqual(unpriced, [])
        return rule.decide(runs, "traps", "before", "after")

    def test_fixes_1_to_3_go_on(self):
        v = self.verdict("traps-fixes13-20261209.json")
        self.assertEqual((v["successes"], v["D"], v["holds"]), ({"before": 42, "after": 45}, 3, True))

    def test_fix_4_stops(self):
        v = self.verdict("traps-fix4-20261209.json")
        self.assertEqual((v["successes"], v["D"], v["successes_ok"], v["cost_ok"]), ({"before": 46, "after": 44}, -2, False, False))

    def test_thinking_off_stops_though_cheaper(self):
        v = self.verdict("traps-thinking-off-20261209.json")
        self.assertEqual((v["D"], v["cost_ok"], v["holds"]), (-5, True, False))

    def test_the_a_a_goes_on(self):
        v = self.verdict("traps-aa-20261209.json")
        self.assertEqual((v["D"], v["holds"]), (0, True))


class ReadTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def trial(self, job: str, name: str, reward, cost) -> None:
        d = self.root / job / name
        (d / "agent").mkdir(parents=True)
        (d / "result.json").write_text(json.dumps({"verifier_result": {"rewards": {"reward": reward}}}))
        (d / "agent" / "invincible-agent.jsonl").write_text(json.dumps({"type": "final", "cost_usd": cost}) + "\n" if cost is not None else "")

    def test_the_command_line(self):
        cmd = [sys.executable, "-I", str(RULE)]
        stopped = subprocess.run([*cmd, "traps", str(FIXTURES / "traps-fix4-20261209.json")], capture_output=True, text=True, timeout=120)
        self.assertEqual(stopped.returncode, 1, stopped.stderr)
        self.assertIn("successes D = -2", stopped.stdout)
        self.assertIn("the rule doesn't hold", stopped.stdout)
        for arm in ("base", "after"):
            for task in range(14):
                for k in range(3):
                    self.trial(arm, f"t{task:02d}__{k}", 1.0, 0.03)
        self.trial("after", "t00__x", None, None)   # an error with no cost: named, counted $0
        held = subprocess.run([*cmd, "tb2", str(self.root / "base"), str(self.root / "after"), "--json"], capture_output=True, text=True, timeout=120)
        verdict = json.loads(held.stdout)
        self.assertEqual(held.returncode, 0 if verdict["holds"] else 1, held.stderr)
        self.assertEqual((verdict["runs"], verdict["successes"]), ({"base": 42, "after": 43}, {"base": 42, "after": 42}))
        self.assertEqual(verdict["unpriced"], ["after t00__x"])
        missing = subprocess.run([*cmd, "tb2", str(self.root / "nowhere"), str(self.root / "after")], capture_output=True, text=True, timeout=120)
        self.assertEqual(missing.returncode, 2)


class NamedTest(unittest.TestCase):
    """A named-task A/B: 4 tasks, one trial a task in each arm's job of each of 12 rounds, pooled by task."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def trial(self, job: str, name: str, reward, cost=0.03) -> None:
        d = self.root / job / name
        (d / "agent").mkdir(parents=True)
        (d / "result.json").write_text(json.dumps({"verifier_result": {"rewards": {"reward": reward}}}))
        (d / "agent" / "invincible-agent.jsonl").write_text(json.dumps({"type": "final", "cost_usd": cost}) + "\n")

    def rounds(self, base: dict[str, int], after: dict[str, int], cost: dict[str, float] | None = None) -> list[str]:
        """Each task passes its first n of 12 rounds in each arm; returns the command's job arguments."""
        args: dict[str, list[str]] = {"base": [], "after": []}
        for arm, passes in (("base", base), ("after", after)):
            for r in range(1, 13):
                job = f"fix-{arm}-r{r}"
                for task, n in passes.items():
                    self.trial(job, f"{task}__{arm}{r}", 1.0 if r <= n else 0.0, (cost or {}).get(arm, 0.03))
                args[arm].append(str(self.root / job))
        return ["--base", *args["base"], "--after", *args["after"]]

    def run_rule(self, jobs: list[str]) -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, "-I", str(RULE), "named", *jobs, "--json"], capture_output=True, text=True, timeout=120)

    def verdict(self, jobs: list[str]) -> dict:
        out = self.run_rule(jobs)
        self.assertIn(out.returncode, (0, 1), out.stderr)
        v = json.loads(out.stdout)
        self.assertEqual(out.returncode, 0 if v["holds"] else 1)
        return v

    def test_seven_more_passes_of_48_hold(self):
        v = self.verdict(self.rounds({"a": 6, "b": 6, "c": 6, "d": 6}, {"a": 10, "b": 9, "c": 6, "d": 6}))
        self.assertEqual((v["runs"], v["successes"]), ({"base": 48, "after": 48}, {"base": 24, "after": 31}))
        self.assertEqual((v["D"], v["task_D"], v["holds"]), (7, {"a": 4, "b": 3, "c": 0, "d": 0}, True))

    def test_six_more_dont(self):
        v = self.verdict(self.rounds({"a": 6, "b": 6, "c": 6, "d": 6}, {"a": 9, "b": 9, "c": 6, "d": 6}))
        self.assertEqual((v["D"], v["holds"]), (6, False))

    def test_a_task_three_worse_stops_it_whatever_the_total(self):
        v = self.verdict(self.rounds({"a": 3, "b": 3, "c": 3, "d": 9}, {"a": 9, "b": 8, "c": 3, "d": 6}))
        self.assertEqual((v["D"], v["task_D"]["d"], v["holds"]), (8, -3, False))

    def test_a_task_two_worse_is_allowed(self):
        v = self.verdict(self.rounds({"a": 3, "b": 3, "c": 3, "d": 9}, {"a": 8, "b": 8, "c": 3, "d": 7}))
        self.assertEqual((v["D"], v["task_D"]["d"], v["holds"]), (8, -2, True))

    def test_dearer_passes_stop_it(self):
        # 31 passes for 48 x $0.045 against 24 for 48 x $0.03: 1.5 x 24/31 = 1.16 times the cost per pass.
        v = self.verdict(self.rounds({"a": 6, "b": 6, "c": 6, "d": 6}, {"a": 10, "b": 9, "c": 6, "d": 6}, {"after": 0.045}))
        self.assertEqual((v["D"], v["cost_per_pass_ratio"], v["cost_ok"], v["holds"]), (7, round(1.5 * 24 / 31, 4), False, False))

    def test_a_trial_that_never_started_in_any_round_voids_it(self):
        jobs = self.rounds({"a": 6, "b": 6, "c": 6, "d": 6}, {"a": 10, "b": 9, "c": 6, "d": 6})
        d = self.root / "fix-after-r5" / "c__lost"
        (d / "agent" / "setup").mkdir(parents=True)
        (d / "result.json").write_text(json.dumps({"verifier_result": None, "exception_info": {"exception_type": "AgentSetupTimeoutError"}}))
        void = self.run_rule(jobs)
        self.assertEqual((void.returncode, void.stdout), (3, ""))
        self.assertIn("after fix-after-r5 c__lost (AgentSetupTimeoutError)", void.stderr)

    def test_a_plan_of_its_own_names_its_bar_with_gain(self):
        # 2 tasks x 12 rounds (command-paths): its bar, +5 of 24, set by named_power.py before any run.
        held = self.verdict(self.rounds({"a": 4, "b": 11}, {"a": 9, "b": 11}) + ["--gain", "5"])
        self.assertEqual((held["D"], held["holds"]), (5, True))

    def test_under_its_own_bar_it_doesnt_hold(self):
        short = self.verdict(self.rounds({"a": 4, "b": 11}, {"a": 8, "b": 11}) + ["--gain", "5"])
        self.assertEqual((short["D"], short["holds"]), (4, False))

    def test_a_bar_below_one_is_refused(self):
        out = self.run_rule(self.rounds({"a": 4, "b": 11}, {"a": 4, "b": 11}) + ["--gain", "0"])
        self.assertEqual(out.returncode, 2)
        self.assertIn("the bar for D is at least 1", out.stderr)

    def test_without_gain_the_bar_is_named_gain(self):
        v = self.verdict(self.rounds({"a": 4, "b": 11}, {"a": 9, "b": 11}))
        self.assertEqual((v["D"], v["holds"]), (5, False))

    def test_rounds_must_pair(self):
        jobs = self.rounds({"a": 4}, {"a": 4})
        short = self.run_rule(jobs[:-1])
        self.assertEqual(short.returncode, 2)
        self.assertIn("12 base job folders and 11 after", short.stderr)


if __name__ == "__main__":
    unittest.main()


class NoVerdictTest(unittest.TestCase):
    """A traps batch whose runs never reached the model measured nothing: "no verdict" (exit 3), never "doesn't hold"."""

    def run_rule(self, path: Path) -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, "-I", str(RULE), "traps", str(path)], capture_output=True, text=True, timeout=120)

    def write(self, records: list[dict]) -> Path:
        d = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: [f.unlink() for f in d.iterdir()] and d.rmdir())
        path = d / "results.json"
        path.write_text(json.dumps({"records": records}))
        return path

    def test_the_12_dec_batch_that_reached_no_model_has_no_verdict(self):
        void = self.run_rule(FIXTURES / "traps-void-20261212.json")
        self.assertEqual(void.returncode, 3, void.stdout + void.stderr)
        self.assertIn("no verdict: no run in the before arm reached the model", void.stderr)
        self.assertNotIn("the rule doesn't hold", void.stdout)

    def test_one_arm_that_reached_no_model_is_no_verdict_either(self):
        reached = [{"trap": f"t{i}", "arm": "before", "rep": 1, "success": True, "costUsd": 0.004} for i in range(5)]
        dead = [{"trap": f"t{i}", "arm": "after", "rep": 1, "success": False, "status": "error", "toolCalls": 0, "costUsd": 0} for i in range(5)]
        void = self.run_rule(self.write(reached + dead))
        self.assertEqual(void.returncode, 3, void.stdout + void.stderr)
        self.assertIn("no verdict: no run in the after arm reached the model", void.stderr)

    def test_failed_runs_that_reached_the_model_still_get_a_verdict(self):
        # Every run failed, but each spent something, made a tool call or ended as only a model's reply ends one.
        before = [{"trap": f"t{i}", "arm": "before", "rep": 1, "success": True, "costUsd": 0.004} for i in range(4)]
        after = [
            {"trap": "t0", "arm": "after", "rep": 1, "success": False, "costUsd": 0.003},
            {"trap": "t1", "arm": "after", "rep": 1, "success": False, "costUsd": None, "toolCalls": 2},
            {"trap": "t2", "arm": "after", "rep": 1, "success": False, "costUsd": None, "status": "max_turns"},
            {"trap": "t3", "arm": "after", "rep": 1, "success": False, "costUsd": 0, "status": "error"},
        ]
        judged = self.run_rule(self.write(before + after))
        self.assertEqual(judged.returncode, 1, judged.stdout + judged.stderr)
        self.assertIn("the rule doesn't hold", judged.stdout)


class NeverStartedTest(unittest.TestCase):
    """A TB2 trial whose agent never started measured nothing: the step has no verdict (exit 3) until it is run again,
    never a verdict that counts it as a failed trial that cost $0. Harbor leaves such a trial when the container or the
    agent's setup fails: there is no agent log, which the adapter opens as the agent starts. On 12 Dec 2026, 33 of the
    84 trials of a step 2 timed out in agent setup (AgentSetupTimeoutError) and were counted as failed and free."""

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
        """Both arms, 14 tasks x 3, every trial passing at $0.03; the base trials named in `never` never started."""
        for arm in ("base", "after"):
            for task in range(14):
                for k in range(3):
                    name = f"t{task:02d}__{k}"
                    if arm == "base" and name in never:
                        self.never_started(arm, name)
                    else:
                        self.started(arm, name, 1.0, 0.03)

    def run_rule(self) -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, "-I", str(RULE), "tb2", str(self.root / "base"), str(self.root / "after"), "--json"],
                              capture_output=True, text=True, timeout=120)

    def test_a_trial_that_never_started_voids_the_step(self):
        self.jobs({"t00__0", "t05__2"})
        void = self.run_rule()
        self.assertEqual(void.returncode, 3, void.stdout + void.stderr)
        self.assertEqual(void.stdout, "", "no verdict")
        self.assertIn("never started", void.stderr)
        for name in ("base t00__0 (AgentSetupTimeoutError)", "base t05__2 (AgentSetupTimeoutError)"):
            self.assertIn(name, void.stderr)

    def test_an_agent_that_started_and_failed_still_counts_as_a_failed_trial(self):
        # The agent started (its log is there, empty: it ended before any model call): the rule's error, not a void.
        self.jobs(set())
        self.started("base", "t00__0", None, None, "NonZeroAgentExitCodeError")
        judged = self.run_rule()
        self.assertIn(judged.returncode, (0, 1), judged.stderr)
        verdict = json.loads(judged.stdout)
        self.assertEqual((verdict["successes"]["base"], verdict["runs"]["base"]), (41, 42))
        self.assertEqual(verdict["unpriced"], ["base t00__0"])


class GateScreenTest(unittest.TestCase):
    """Step 1 for a change to the done-gate's wording (`traps --gate`): only traps whose every run, in both arms, reached
    the gate (counters.gate_rounds >= 1) count, and the others are named. On 12 Dec 2026 #141's wording reached the model
    in 10 of the 18 traps; in the other 8 (gate_rounds 0 in every run of both arms) the arms were the same prompt, an A/A,
    and they decided its verdict: -2 there against +1 where the gate fired."""

    def runs(self, trap: str, arm: str, outcomes: list[bool], gate: int | None) -> list[dict]:
        counters = None if gate is None else {"gate_rounds": gate, "tool_calls": 3}
        return [{"trap": trap, "arm": arm, "rep": i + 1, "success": ok, "costUsd": 0.002, "status": "done", "counters": counters}
                for i, ok in enumerate(outcomes)]

    def gate_traps(self) -> list[dict]:
        return [r for t in ("g1", "g2", "g3") for arm in ("before", "after") for r in self.runs(t, arm, [True] * 3, 1)]

    def write(self, records: list[dict]) -> Path:
        d = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: [f.unlink() for f in d.iterdir()] and d.rmdir())
        path = d / "results.json"
        path.write_text(json.dumps({"records": records}))
        return path

    def run_rule(self, path: Path, *flags: str) -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, "-I", str(RULE), "traps", *flags, str(path)], capture_output=True, text=True, timeout=120)

    def test_only_traps_that_reached_the_gate_in_every_run_count(self):
        # Where the gate never fired the arms ran the same prompt, and after lost two there by chance.
        inert = self.runs("inert", "before", [True] * 3, 0) + self.runs("inert", "after", [True, False, False], 0)
        path = self.write(self.gate_traps() + inert)
        plain = self.run_rule(path, "--json")
        self.assertEqual((plain.returncode, json.loads(plain.stdout)["D"]), (1, -2), plain.stderr)
        screened = self.run_rule(path, "--gate", "--json")
        self.assertEqual(screened.returncode, 0, screened.stderr)
        verdict = json.loads(screened.stdout)
        self.assertEqual((verdict["D"], verdict["units"], verdict["holds"]), (0, 3, True))
        self.assertEqual(verdict["gate_screen"], {"counted": ["g1", "g2", "g3"],
                                                  "excluded": {"inert": "before 0/3, after 0/3 runs reached the gate"}})

    def test_a_trap_with_one_run_short_of_the_gate_is_out(self):
        partial = self.runs("partial", "before", [True] * 3, 1) + self.runs("partial", "after", [True] * 2, 1) \
            + [dict(self.runs("partial", "after", [True], 0)[0], rep=3)]
        verdict = json.loads(self.run_rule(self.write(self.gate_traps() + partial), "--gate", "--json").stdout)
        self.assertEqual(verdict["gate_screen"]["excluded"], {"partial": "before 3/3, after 2/3 runs reached the gate"})

    def test_a_run_without_counters_did_not_reach_the_gate(self):
        killed = self.runs("killed", "before", [True] * 3, 1) + self.runs("killed", "after", [False], None) \
            + [dict(r, rep=r["rep"] + 1) for r in self.runs("killed", "after", [True] * 2, 1)]
        verdict = json.loads(self.run_rule(self.write(self.gate_traps() + killed), "--gate", "--json").stdout)
        self.assertEqual(verdict["gate_screen"]["excluded"], {"killed": "before 3/3, after 2/3 runs reached the gate"})

    def test_the_report_names_the_excluded_traps(self):
        inert = [r for arm in ("before", "after") for r in self.runs("inert", arm, [True] * 3, 0)]
        text = self.run_rule(self.write(self.gate_traps() + inert), "--gate").stdout
        self.assertIn("gate screen: 3 traps counted; excluded: inert (before 0/3, after 0/3 runs reached the gate)", text)

    def test_no_trap_that_reached_the_gate_is_no_verdict(self):
        inert = [r for arm in ("before", "after") for r in self.runs("inert", arm, [True] * 3, 0)]
        void = self.run_rule(self.write(inert), "--gate")
        self.assertEqual(void.returncode, 3, void.stdout + void.stderr)
        self.assertIn("no verdict: no trap's runs all reached the gate in both arms", void.stderr)
