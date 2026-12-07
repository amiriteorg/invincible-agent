"""Tests for invbench.ledger: the spend ledger brought in line with the job folders."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from invbench import ledger  # noqa: E402
from invbench.summarize import DEFAULT_PRICES, PriceBook  # noqa: E402


class LedgerTest(unittest.TestCase):
    def test_reconcile_appends_corrections_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            job = root / "tb2-x__dsh__deepseek-deepseek-flash__all"
            job.mkdir()
            (job / "result.json").write_text(json.dumps({"id": "j"}))
            (job / "invbench-run.json").write_text(json.dumps({"harness": "dsh", "model": "deepseek/deepseek-flash"}))
            # Sunday (off-peak): 1M uncached input = $0.15.
            for name, n_in in (("a", 1_000_000), ("b", 2_000_000)):
                d = job / f"{name}__x"
                d.mkdir()
                (d / "result.json").write_text(json.dumps({
                    "task_name": name, "trial_name": f"{name}__x", "finished_at": "2026-12-06T10:00:00Z",
                    "agent_info": {"name": "claude-code"},
                    "agent_result": {"n_input_tokens": n_in, "n_cache_tokens": 0, "n_output_tokens": 0},
                    "agent_execution": {"started_at": "2026-12-06T09:00:00Z", "finished_at": "2026-12-06T09:10:00Z"},
                    "verifier_result": {"rewards": {"reward": 1.0}}}))
            book = root / "ledger.jsonl"
            # The gate recorded a twice and b right, and another job is untouched.
            book.write_text("\n".join(json.dumps(e) for e in [
                {"job": job.name, "trial": "a__x", "cost_usd": 0.30, "estimated": False, "agent_sec": 600},
                {"job": job.name, "trial": "b__x", "cost_usd": 0.30, "estimated": False, "agent_sec": 600},
                {"job": "other", "trial": "z__x", "cost_usd": 1.0, "estimated": False},
            ]) + "\n")
            self.assertEqual(ledger.main(["reconcile", "--ledger", str(book), str(job), "--apply"]), 0)
            entries = ledger.read_entries(book)
            fix = entries[-1]
            self.assertEqual((fix["event"], fix["trial"], fix["cost_usd"], fix["recorded"], fix["recounted"]),
                             ("correction", "a__x", -0.15, 0.3, 0.15))
            self.assertAlmostEqual(sum(e["cost_usd"] for e in entries if e.get("job") == job.name), 0.45)
            # Nothing left to correct the second time.
            self.assertEqual(ledger.corrections(book, job, PriceBook.load(DEFAULT_PRICES)), [])


if __name__ == "__main__":
    unittest.main()
