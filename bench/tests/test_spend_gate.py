"""Tests for the spend guard plugin (needs Harbor importable; skipped otherwise)."""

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
    from invbench import spend_gate
except ImportError as exc:  # Harbor not installed in this interpreter
    spend_gate = None
    SKIP = f"Harbor not importable: {exc}"
else:
    SKIP = ""

MODEL = "deepseek/deepseek-flash"


def trial_result(n_in, n_cache, n_out, start="2026-12-06T08:00:00Z", end="2026-12-06T08:10:00Z"):
    """A finished trial on a Sunday (off-peak), ten minutes of agent time."""
    return SimpleNamespace(
        agent_result=SimpleNamespace(n_input_tokens=n_in, n_cache_tokens=n_cache, n_output_tokens=n_out),
        agent_execution=SimpleNamespace(started_at=start, finished_at=end),
    )


class FakeJob:
    def __init__(self, job_dir: Path):
        self.job_dir = job_dir
        self.config = SimpleNamespace(agents=[SimpleNamespace(model_name=MODEL)])
        self.started, self.ended = [], []

    def on_trial_started(self, callback):
        self.started.append(callback)

    def on_trial_ended(self, callback):
        self.ended.append(callback)


@unittest.skipIf(spend_gate is None, SKIP)
class SpendGateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.ledger = self.root / "ledger.jsonl"
        self.cap_file = self.root / "cap.json"

    def tearDown(self):
        self.tmp.cleanup()

    def gate(self, job="job-a", **kwargs):
        g = spend_gate.SpendGate(ledger=str(self.ledger), cap_file=str(self.cap_file), poll_sec=0.01, **kwargs)
        job_obj = FakeJob(self.root / job)
        asyncio.run(g.on_job_start(job_obj))
        return g, job_obj

    def end_trial(self, job_obj, name, result):
        asyncio.run(job_obj.ended[0](SimpleNamespace(trial_name=name, result=result)))

    def test_price_trial(self):
        prices = spend_gate.PriceBook.load(spend_gate.DEFAULT_PRICES)
        cost, secs = spend_gate.price_trial(trial_result(2_000_000, 1_000_000, 100_000), MODEL, prices)
        self.assertAlmostEqual(cost, 1_000_000 * 0.15e-6 + 1_000_000 * 0.003e-6 + 100_000 * 0.6e-6)
        self.assertEqual(secs, 600.0)

    def test_ledger_is_shared_between_jobs(self):
        _, a = self.gate("job-a")
        _, b = self.gate("job-b")
        self.end_trial(a, "t1", trial_result(1_000_000, 0, 0))   # $0.15
        self.end_trial(b, "t2", trial_result(2_000_000, 0, 0))   # $0.30
        entries = spend_gate.read_ledger(self.ledger)
        self.assertEqual(spend_gate.ledger_totals(entries, "job-a")[0], 0.15)
        self.assertAlmostEqual(spend_gate.ledger_totals(entries, "job-b")[1], 0.45)

    def test_job_over_its_cap_stops(self):
        _, job = self.gate(job_cap_usd=0.2)
        with mock.patch.object(spend_gate.os, "kill") as kill:
            self.end_trial(job, "t1", trial_result(1_000_000, 0, 0))   # $0.15, under
            kill.assert_not_called()
            self.end_trial(job, "t2", trial_result(1_000_000, 0, 0))   # $0.30, over
            kill.assert_called_once()
        events = [json.loads(l)["event"] for l in (job.job_dir / "spend-gate.jsonl").read_text().splitlines()]
        self.assertIn("stop", events)

    def test_total_over_cap_pauses_until_cap_raised(self):
        _, job = self.gate(total_cap_usd=0.1)
        self.end_trial(job, "t1", trial_result(1_000_000, 0, 0))       # $0.15 > $0.10

        async def start_then_raise():
            waiting = asyncio.create_task(job.started[0](SimpleNamespace(trial_name="t2")))
            await asyncio.sleep(0.05)
            self.assertFalse(waiting.done())                           # held
            self.cap_file.write_text(json.dumps({"total_cap_usd": 1.0}))
            await asyncio.wait_for(waiting, timeout=2)                 # released

        asyncio.run(start_then_raise())
        events = [json.loads(l)["event"] for l in (job.job_dir / "spend-gate.jsonl").read_text().splitlines()]
        self.assertEqual([e for e in events if e in ("paused", "resumed")], ["paused", "resumed"])

    def test_an_unreadable_cap_file_keeps_the_last_cap_and_says_so_once(self):
        gate, job = self.gate(total_cap_usd=60.0)
        self.cap_file.write_text(json.dumps({"total_cap_usd": 5}))
        self.assertEqual(gate.total_cap(), 5.0)
        for text in ("", '{"total_cap_usd": 3', '{"total_cap": 3}', '{"total_cap_usd": NaN}', "3"):
            self.cap_file.write_text(text)
            self.assertEqual(gate.total_cap(), 5.0, text)
        events = [json.loads(l) for l in (job.job_dir / "spend-gate.jsonl").read_text().splitlines()]
        self.assertEqual([e["cap"] for e in events if e["event"] == "cap_file_unreadable"], [5.0])
        self.cap_file.write_text(json.dumps({"total_cap_usd": 3}))
        self.assertEqual(gate.total_cap(), 3.0)
        self.cap_file.unlink()
        self.assertEqual(gate.total_cap(), 60.0, "no file: the cap the job started with")

    DRY = {"status": 200, "is_available": False, "usd": -0.01,
           "infos": [{"currency": "USD", "total_balance": "-0.01", "granted_balance": "0.00", "topped_up_balance": "-0.01"}]}
    FUNDED = {"status": 200, "is_available": True, "usd": 99.0,
              "infos": [{"currency": "USD", "total_balance": "99.00", "granted_balance": "0.00", "topped_up_balance": "99.00"}]}

    def test_dry_account_holds_new_trials_until_topped_up(self):
        hold = self.root / "balance-hold.json"
        answers = [self.DRY]
        with mock.patch.dict(spend_gate.os.environ, {"TEST_KEY": "k"}), \
             mock.patch.object(spend_gate.balance, "fetch", side_effect=lambda key: answers[-1]) as fetch:
            _, job = self.gate(balance_key_env="TEST_KEY", balance_hold_file=str(hold))

            async def start_then_top_up():
                waiting = asyncio.create_task(job.started[0](SimpleNamespace(trial_name="t1")))
                await asyncio.sleep(0.05)
                self.assertFalse(waiting.done())                         # held: the account is dry
                self.assertEqual(json.loads(hold.read_text())["job"], "job-a")
                answers.append(self.FUNDED)
                await asyncio.wait_for(waiting, timeout=2)               # released once funded

            asyncio.run(start_then_top_up())
            self.assertTrue(all(c.args == ("k",) for c in fetch.call_args_list))
        self.assertFalse(hold.exists())
        events = [json.loads(l)["event"] for l in (job.job_dir / "spend-gate.jsonl").read_text().splitlines()]
        self.assertEqual([e for e in events if e.startswith("balance")], ["balance-paused", "balance-resumed"])

    def test_balance_under_the_reserve_holds_and_unanswered_check_does_not(self):
        low = dict(self.FUNDED, usd=3.0, infos=[{"currency": "USD", "total_balance": "3.00",
                                                  "granted_balance": "0.00", "topped_up_balance": "3.00"}])
        with mock.patch.dict(spend_gate.os.environ, {"TEST_KEY": "k"}), \
             mock.patch.object(spend_gate.balance, "fetch", return_value=low):
            _, job = self.gate(balance_key_env="TEST_KEY", balance_reserve_usd=5.0)

            async def held():
                waiting = asyncio.create_task(job.started[0](SimpleNamespace(trial_name="t1")))
                await asyncio.sleep(0.05)
                self.assertFalse(waiting.done())
                waiting.cancel()

            asyncio.run(held())
        with mock.patch.dict(spend_gate.os.environ, {"TEST_KEY": "k"}), \
             mock.patch.object(spend_gate.balance, "fetch", return_value={"status": None, "infos": []}):
            _, job = self.gate("job-b", balance_key_env="TEST_KEY")
            asyncio.run(asyncio.wait_for(job.started[0](SimpleNamespace(trial_name="t1")), timeout=2))

    def test_no_balance_check_without_a_key_variable(self):
        with mock.patch.object(spend_gate.balance, "fetch") as fetch:
            _, job = self.gate()
            asyncio.run(asyncio.wait_for(job.started[0](SimpleNamespace(trial_name="t1")), timeout=2))
        fetch.assert_not_called()

    def test_trial_without_tokens_is_estimated_from_the_job_rate(self):
        _, job = self.gate()
        self.end_trial(job, "t1", trial_result(1_000_000, 0, 0))       # $0.15 over 600 s
        self.end_trial(job, "t2", trial_result(None, None, None))      # no counts, 600 s
        self.end_trial(job, "t3", trial_result(0, 0, 0))               # cut off: zeros, 600 s
        entries = spend_gate.read_ledger(self.ledger)
        self.assertTrue(entries[1]["estimated"])
        self.assertAlmostEqual(entries[1]["cost_usd"], 0.15)
        self.assertTrue(entries[2]["estimated"])
        self.assertAlmostEqual(entries[2]["cost_usd"], 0.15)


if __name__ == "__main__":
    unittest.main()
