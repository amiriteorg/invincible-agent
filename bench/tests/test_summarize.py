"""Tests for invbench.summarize: pass rate, tokens, pricing, CI-gate time, Markdown and index."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from invbench import summarize  # noqa: E402

PRICES = Path(__file__).resolve().parents[1] / "prices.json"


def _trial(name: str, reward: float | None, exc: str | None, tokens: tuple | None, agent_start: str):
    n_in, n_cache, n_out = tokens or (None, None, None)
    return {
        "task_name": name,
        "trial_name": f"{name}__abc",
        "agent_info": {"name": "claude-code", "version": "2.1.337"},
        "agent_result": {
            "n_input_tokens": n_in,
            "n_cache_tokens": n_cache,
            "n_output_tokens": n_out,
            "cost_usd": 1.5 if tokens else None,
        },
        "verifier_result": None if reward is None else {"rewards": {"reward": reward}},
        "exception_info": None if exc is None else {"exception_type": exc},
        "started_at": "2026-12-05T23:00:00Z",
        "finished_at": "2026-12-05T23:10:00Z",
        "agent_execution": {"started_at": agent_start, "finished_at": agent_start.replace(":00:00", ":04:00")},
    }


class SummarizeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.job = Path(self.tmp.name) / "jobs" / "job-1"
        self.job.mkdir(parents=True)
        (self.job / "result.json").write_text(
            json.dumps({"id": "j1", "started_at": "2026-12-07T08:00:00", "finished_at": "2026-12-07T09:30:00"})
        )
        (self.job / "invbench-run.json").write_text(
            json.dumps({"harness": "claude-code", "model": "deepseek/deepseek-flash", "dataset": "terminal-bench@2.0"})
        )
        trials = [
            # Monday 2026-12-07 08:00 UTC is peak; 1M uncached input + 1M cached + 1M output.
            _trial("a", 1.0, None, (2_000_000, 1_000_000, 1_000_000), "2026-12-07T08:00:00Z"),
            # Sunday 2026-12-06 is off-peak.
            _trial("b", 0.0, None, (1_000_000, 0, 0), "2026-12-06T08:00:00Z"),
            _trial("c", None, "AgentTimeoutError", None, "2026-12-07T08:00:00Z"),
        ]
        for t in trials:
            d = self.job / t["trial_name"]
            d.mkdir()
            (d / "result.json").write_text(json.dumps(t))
        gate = [
            {"at": "2026-12-07T08:10:00+00:00", "event": "hold", "trial": "x"},
            {"at": "2026-12-07T08:12:00+00:00", "event": "hold", "trial": "y"},
            {"at": "2026-12-07T08:15:00+00:00", "event": "release", "trial": "x"},
            {"at": "2026-12-07T08:20:00+00:00", "event": "release", "trial": "y"},
        ]
        (self.job / "ci-gate.jsonl").write_text("\n".join(json.dumps(g) for g in gate) + "\n")

    def tearDown(self):
        self.tmp.cleanup()

    def test_summary(self):
        s = summarize.summarize(self.job, summarize.PriceBook.load(PRICES))
        self.assertEqual(s["tasks"], {"n": 3, "passed": 1, "failed": 2, "errored": 1, "pass_rate": 0.3333, "mean_reward": 0.3333})
        self.assertEqual(s["tokens"]["input_total"], 3_000_000)
        self.assertEqual(s["tokens"]["input_cached"], 1_000_000)
        self.assertEqual(s["tokens"]["output"], 1_000_000)
        self.assertEqual(s["tokens"]["trials_reporting"], 2)
        # a: peak 1M*0.30 + 1M*0.006 + 1M*1.20 = 1.506 ; b: off-peak 1M*0.15 = 0.15
        self.assertAlmostEqual(s["cost_usd"]["computed"], 1.656, places=6)
        # off-peak basis: a at 0.15 + 0.003 + 0.6 = 0.753 ; b 0.15
        self.assertAlmostEqual(s["cost_usd"]["off_peak_basis"], 0.903, places=6)
        self.assertEqual(s["cost_usd"]["harness_reported"], 3.0)
        tiers = {t["task"]: t["price_tier"] for t in s["trials"]}
        self.assertEqual(tiers, {"a": "peak", "b": "off_peak", "c": None})
        # a and c ran on Monday 08:00, inside 06-10 (c has no token counts, but its agent ran then)
        self.assertEqual(s["peak_window_trials"], ["a", "c"])
        md = summarize.render_markdown(s)
        self.assertIn("2 trials ran (at least partly) in the model provider's peak window", md)
        self.assertIn("4m 00s †", md)
        self.assertEqual(s["time"]["wall_sec"], 5400.0)
        self.assertEqual(s["time"]["ci_gate_closed_sec"], 600.0)  # 08:10-08:20, overlapping holds
        self.assertEqual(s["time"]["ci_gate_holds"], 2)
        self.assertEqual((s["time"]["peak_gate_closed_sec"], s["time"]["peak_gate_holds"]), (0.0, 0))
        self.assertNotIn("Peak hold", md)
        self.assertEqual(s["harness_version"], "2.1.337")
        self.assertEqual(s["errors"], {"AgentTimeoutError": 1})

    def test_peak_gate_holds_reported(self):
        hold = [{"at": "2026-12-08T00:40:00+00:00", "event": "hold", "trial": "a"},
                {"at": "2026-12-08T04:00:00+00:00", "event": "release", "trial": "a"}]
        (self.job / "peak-gate.jsonl").write_text("\n".join(json.dumps(h) for h in hold) + "\n")
        s = summarize.summarize(self.job, summarize.PriceBook.load(PRICES))
        self.assertEqual((s["time"]["peak_gate_closed_sec"], s["time"]["peak_gate_holds"]), (12000.0, 1))
        self.assertIn("- Peak hold: 1 trial starts waited until they could finish before the provider's peak window",
                      summarize.render_markdown(s))

    def test_cut_off_goose_run_takes_usage_from_its_session_store(self):
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from test_usage_and_redact import make_goose_store

        make_goose_store(self.job / "c__abc", [("s1", 1_000_000, 0, 0)])
        s = summarize.summarize(self.job, summarize.PriceBook.load(PRICES))
        c = next(t for t in s["trials"] if t["task"] == "c")
        self.assertEqual((c["n_input_tokens"], c["usage_source"]), (1_000_000, "goose-session-store"))
        self.assertEqual(c["price_tier"], "peak")   # Monday 08:00-08:04 UTC
        self.assertEqual(s["usage_from_goose_store"], ["c"])
        self.assertIn("Token counts of 1 runs cut off", summarize.render_markdown(s))

    def test_outputs(self):
        out = Path(self.tmp.name) / "results"
        self.assertEqual(summarize.main([str(self.job), "--out-dir", str(out), "--prices", str(PRICES)]), 0)
        md = (out / "job-1.md").read_text()
        self.assertIn("| 1/3 (33.3%) |", md)
        self.assertIn("AgentTimeoutError", md)
        index = (out / "index.md").read_text()
        self.assertIn("[claude-code](job-1.md)", index)
        self.assertEqual(json.loads((out / "job-1.json").read_text())["schema"], summarize.SCHEMA)

    def test_table_sorts_by_pass_rate(self):
        out = Path(self.tmp.name) / "results"
        summarize.main([str(self.job), "--out-dir", str(out), "--prices", str(PRICES)])
        other = json.loads((out / "job-1.json").read_text())
        other["harness"], other["tasks"]["pass_rate"], other["tasks"]["passed"] = "better", 0.9, 3
        (out / "job-2.json").write_text(json.dumps(other))
        import contextlib, io
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.assertEqual(summarize.main(["--table", str(out / "job-1.json"), str(out / "job-2.json")]), 0)
        rows = [line for line in buf.getvalue().splitlines() if line.startswith("| 2026")]
        self.assertEqual([r.split("|")[2].strip() for r in rows], ["better", "claude-code"])

    def test_unknown_version_ignored_beside_real_one(self):
        d = self.job / "c__abc"
        res = json.loads((d / "result.json").read_text())
        res["agent_info"]["version"] = "unknown"
        (d / "result.json").write_text(json.dumps(res))
        s = summarize.summarize(self.job, summarize.PriceBook.load(PRICES))
        self.assertEqual(s["harness_version"], "2.1.337")

    def test_contamination_columns(self):
        d = self.job / "a__abc"
        (d / "agent").mkdir()
        (d / "agent" / "log.jsonl").write_text(
            '{"name": "bash", "args": {"command": "curl -s https://raw.githubusercontent.com/'
            'harbor-framework/terminal-bench-2/main/a/tests/test_outputs.py"}}\n')
        for trial in self.job.iterdir():
            if (trial / "result.json").is_file():
                res = json.loads((trial / "result.json").read_text())
                res["finished_at"] = "2026-12-07T09:00:00Z"
                (trial / "result.json").write_text(json.dumps(res))
        s = summarize.summarize(self.job, summarize.PriceBook.load(PRICES))
        self.assertEqual(s["contamination"]["passed_adjusted"], 0)
        self.assertEqual(s["contamination"]["passed_with_fetch"], ["a (A)"])
        self.assertEqual({t["task"]: t["benchmark_fetch"] for t in s["trials"]}["a"], "A")
        self.assertIn("| 0 / 0 |", summarize._row(s))
        self.assertIn("Contamination: 1 passed trials", summarize.render_markdown(s))

    def test_blocked_run_reports_refusals(self):
        meta = json.loads((self.job / "invbench-run.json").read_text())
        meta["benchmark_block"] = "filter-config=abc ca-sha256=AA:BB image=nginx:1.30.6-alpine"
        (self.job / "invbench-run.json").write_text(json.dumps(meta))
        (self.job / "b__abc" / "blocked-requests.log").write_text(
            "2026-12-07T08:01:00+00:00 GET raw.githubusercontent.com /harbor-framework/x 403\n")
        s = summarize.summarize(self.job, summarize.PriceBook.load(PRICES))
        self.assertEqual(s["blocked_requests"], {"trials_with_refusals": ["b"], "total": 1,
                                                 "verifier_trials_with_refusals": [], "verifier_total": 0})
        self.assertEqual({t["task"]: t["blocked_requests"] for t in s["trials"]}, {"a": None, "b": 1, "c": None})
        self.assertIn("Requests to them refused: 1, in 1 trials (b)", summarize.render_markdown(s))
        self.assertNotIn("verifier's own requests", summarize.render_markdown(s))

    def test_the_verifiers_refusals_are_not_the_agents(self):
        meta = json.loads((self.job / "invbench-run.json").read_text())
        meta["benchmark_block"] = "filter-config=abc ca-sha256=AA:BB image=nginx:1.30.6-alpine"
        (self.job / "invbench-run.json").write_text(json.dumps(meta))
        (self.job / "c__abc" / "blocked-requests.log").write_text("")
        (self.job / "c__abc" / "verifier-blocked-requests.log").write_text(
            "2026-12-07T08:01:00+00:00 GET raw.githubusercontent.com /o/r/1111/requirements_test_min.txt 403\n"
            "2026-12-07T08:01:00+00:00 GET raw.githubusercontent.com /o/r/1111/requirements_test_pre.txt 403\n")
        s = summarize.summarize(self.job, summarize.PriceBook.load(PRICES))
        b = s["blocked_requests"]
        self.assertEqual((b["total"], b["trials_with_refusals"]), (0, []))
        self.assertEqual((b["verifier_total"], b["verifier_trials_with_refusals"]), (2, ["c"]))
        self.assertIn("The verifier's own requests refused: 2, in 1 trials (c)", summarize.render_markdown(s))

    def test_unknown_model_is_not_priced(self):
        meta = json.loads((self.job / "invbench-run.json").read_text())
        meta["model"] = "someone/unknown-model"
        (self.job / "invbench-run.json").write_text(json.dumps(meta))
        s = summarize.summarize(self.job, summarize.PriceBook.load(PRICES))
        self.assertIsNone(s["cost_usd"]["computed"])
        self.assertEqual(s["cost_usd"]["trials_priced"], 0)


class PriceTierTest(unittest.TestCase):
    def test_schedule(self):
        book = summarize.PriceBook.load(PRICES)
        entry = book.lookup("deepseek-flash")
        self.assertIsNotNone(entry)
        ts = summarize.parse_ts
        self.assertEqual(book.tier(entry, ts("2026-12-07T01:30:00Z")), "peak")  # Mon 01-04
        self.assertEqual(book.tier(entry, ts("2026-12-07T04:00:00Z")), "off_peak")
        self.assertEqual(book.tier(entry, ts("2026-12-07T09:59:00Z")), "peak")  # Mon 06-10
        self.assertEqual(book.tier(entry, ts("2026-12-05T02:00:00Z")), "off_peak")  # Saturday
        self.assertEqual(book.tier(entry, None), "peak")  # unknown time: never underestimate
        self.assertIs(book.lookup("deepseek/deepseek-v4-flash"), entry)  # legacy alias

    def test_off_peak_start(self):
        book = summarize.PriceBook.load(PRICES)
        entry = book.lookup("deepseek-flash")
        ts = summarize.parse_ts
        start = book.off_peak_start
        # Tuesday 00:30: 20 minutes fit before 01:00; 70 minutes wait for the end of 01-04
        self.assertEqual(start(entry, ts("2026-12-08T00:30:00Z"), 1200), ts("2026-12-08T00:30:00Z"))
        self.assertEqual(start(entry, ts("2026-12-08T00:30:00Z"), 4200), ts("2026-12-08T04:00:00Z"))
        # in the window: its end; the 04-06 gap is too short for three hours, so 10:00
        self.assertEqual(start(entry, ts("2026-12-08T03:30:00Z"), 600), ts("2026-12-08T04:00:00Z"))
        self.assertEqual(start(entry, ts("2026-12-08T04:10:00Z"), 3 * 3600), ts("2026-12-08T10:00:00Z"))
        # a stretch ending exactly when the window opens fits
        self.assertEqual(start(entry, ts("2026-12-08T00:00:00Z"), 3600), ts("2026-12-08T00:00:00Z"))
        # weekends have no peak; Friday evening into Saturday morning is clear
        self.assertEqual(start(entry, ts("2026-12-12T02:00:00Z"), 7200), ts("2026-12-12T02:00:00Z"))
        self.assertEqual(start(entry, ts("2026-12-11T23:50:00Z"), 4 * 3600), ts("2026-12-11T23:50:00Z"))
        # weekday off-peak stretches are 15 hours (10-01): 16 hours fit only from Friday 10:00
        self.assertEqual(start(entry, ts("2026-12-08T10:00:00Z"), 16 * 3600), ts("2026-12-11T10:00:00Z"))
        self.assertEqual([(a.hour, b.hour) for a, b in book.peak_windows(entry, ts("2026-12-08T00:00:00Z"),
                                                                        ts("2026-12-09T00:00:00Z"))], [(1, 4), (6, 10)])
        # a model without a schedule has no windows
        self.assertEqual(book.peak_windows({"schedule": ""}, ts("2026-12-08T00:00:00Z"), ts("2026-12-09T00:00:00Z")), [])


if __name__ == "__main__":
    unittest.main()
