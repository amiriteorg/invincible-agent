"""Tests for token-usage parsing (invbench.usage) and key scrubbing (invbench.redact)."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

BENCH = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BENCH))

from invbench.redact import scrub  # noqa: E402
from invbench.usage import (  # noqa: E402
    GOOSE_SESSIONS,
    Usage,
    dsh_usage,
    find_usage_blocks,
    goose_session_usage,
    iter_json_lines,
    usage_from_dict,
    usage_from_events,
)


def make_goose_store(trial_dir: Path, rows: list[tuple]) -> Path:
    """A Goose session store with the columns the reader uses (Goose's own has more)."""
    import sqlite3

    d = trial_dir / GOOSE_SESSIONS
    d.mkdir(parents=True)
    con = sqlite3.connect(d / "sessions.db")
    con.execute("CREATE TABLE sessions (id TEXT, accumulated_input_tokens INTEGER, "
                "accumulated_cache_read_tokens INTEGER, accumulated_output_tokens INTEGER)")
    con.executemany("INSERT INTO sessions VALUES (?, ?, ?, ?)", rows)
    con.commit()
    con.close()
    return d / "sessions.db"


class UsageTest(unittest.TestCase):
    def test_anthropic_style_adds_cache_to_input(self):
        u = usage_from_dict(
            {"input_tokens": 100, "cache_read_input_tokens": 900, "cache_creation_input_tokens": 50, "output_tokens": 7}
        )
        self.assertEqual((u.input, u.cache_read, u.output), (1050, 900, 7))

    def test_openai_style_input_already_includes_cache(self):
        u = usage_from_dict({"prompt_tokens": 1000, "completion_tokens": 20, "prompt_tokens_details": {"cached_tokens": 600}})
        self.assertEqual((u.input, u.cache_read, u.output), (1000, 600, 20))

    def test_deepseek_cache_hit_field(self):
        u = usage_from_dict({"prompt_tokens": 1000, "completion_tokens": 20, "prompt_cache_hit_tokens": 640})
        self.assertEqual(u.cache_read, 640)

    def test_camel_case_dsh_style(self):
        u = usage_from_dict({"inputTokens": 654, "outputTokens": 310, "cacheReadTokens": 768, "cacheWriteTokens": 0, "totalTokens": 1732})
        self.assertEqual((u.input, u.cache_read, u.output), (1422, 768, 310))

    def test_not_usage(self):
        self.assertIsNone(usage_from_dict({"foo": 1}))
        self.assertIsNone(usage_from_dict("x"))

    def test_find_and_sum(self):
        events = [{"type": "message", "data": {"usage": {"input_tokens": 1, "output_tokens": 2}}},
                  {"type": "x", "items": [{"usage": {"prompt_tokens": 10, "completion_tokens": 3}}]}]
        total = Usage()
        for e in events:
            for block in find_usage_blocks(e):
                total.add(usage_from_dict(block))
        self.assertEqual((total.input, total.output, total.seen), (11, 5, True))

    def test_iter_json_lines_skips_noise(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "out.jsonl"
            p.write_text('progress...\n{"a": 1}\n{broken\n[1, 2]\n{"b": 2}\n')
            self.assertEqual(list(iter_json_lines(p)), [{"a": 1}, {"b": 2}])
            self.assertEqual(list(iter_json_lines(Path(tmp) / "missing")), [])


class InvincibleUsageTest(unittest.TestCase):
    CALL = {"type": "usage", "turn": 1, "input_tokens": 100, "cache_read_tokens": 900,
            "cache_write_tokens": 0, "output_tokens": 50, "reasoning_tokens": 20, "cost_usd": 0.001}

    def test_final_line_wins(self):
        final = {"type": "final", "status": "done", "exit_code": 0, "cost_usd": 0.5,
                 "usage": {"input_tokens": 200, "cache_read_tokens": 1800, "cache_write_tokens": 0,
                           "output_tokens": 100, "reasoning_tokens": 40}}
        total, cost = usage_from_events([self.CALL, self.CALL, final])
        self.assertEqual((total.input, total.cache_read, total.output, cost), (2000, 1800, 100, 0.5))

    def test_cut_off_run_sums_calls(self):
        total, cost = usage_from_events([{"type": "start"}, self.CALL, self.CALL])
        self.assertEqual((total.input, total.cache_read, total.output), (2000, 1800, 100))
        self.assertAlmostEqual(cost, 0.002)

    def test_unknown_call_cost(self):
        call = dict(self.CALL, cost_usd=None)
        total, cost = usage_from_events([self.CALL, call])
        self.assertEqual(total.output, 100)
        self.assertIsNone(cost)


class GooseStoreTest(unittest.TestCase):
    def test_totals_from_session_store(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = make_goose_store(Path(tmp), [("s1", 13_635_345, 13_553_664, 251_470)])
            before = db.read_bytes()
            u = goose_session_usage(Path(tmp))
            self.assertEqual((u.input, u.cache_read, u.output), (13_635_345, 13_553_664, 251_470))
            self.assertEqual(db.read_bytes(), before)   # read from a copy

    def test_no_store_or_no_counts(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertIsNone(goose_session_usage(Path(tmp)))
            make_goose_store(Path(tmp), [("s1", None, None, None)])
            self.assertIsNone(goose_session_usage(Path(tmp)))


def dsh_message(n_in, n_cache, n_out):
    usage = {"inputTokens": n_in, "outputTokens": n_out, "cacheReadTokens": n_cache, "cacheWriteTokens": 0}
    # As dsh writes it: the message's usage, and the same block again in its stream's last chunk.
    return {"type": "assistant/message", "usage": usage,
            "stream": [{"chunk": {"type": "text"}}, {"chunk": {"type": "finish", "usage": dict(usage)}}]}


class DshUsageTest(unittest.TestCase):
    def test_one_usage_per_response(self):
        with tempfile.TemporaryDirectory() as tmp:
            agent = Path(tmp)
            lines = [{"kind": "event", "data": dsh_message(595, 384, 141)},
                     {"kind": "notification", "data": {"payload": {"event": dsh_message(595, 384, 141)}}},
                     {"kind": "event", "data": dsh_message(196, 1024, 93)},
                     {"kind": "event", "data": {"type": "tool/call", "callId": "k1"}}]
            (agent / "dsh-events.jsonl").write_text("\n".join(json.dumps(l) for l in lines) + "\n")
            u = dsh_usage(agent)
            self.assertEqual((u.input, u.cache_read, u.output), (595 + 384 + 196 + 1024, 384 + 1024, 141 + 93))

    def test_killed_run_read_from_the_session_log(self):
        with tempfile.TemporaryDirectory() as tmp:
            agent = Path(tmp)
            self.assertIsNone(dsh_usage(agent))
            log = agent / "dsh-home" / "sessions" / "--app--" / "task"
            log.mkdir(parents=True)
            lines = [{"type": "session", "version": 4},
                     {"type": "assistant/message", "seq": 3, "data": dsh_message(416, 384, 197)}]
            (log / "session.v4.jsonl").write_text("\n".join(json.dumps(l) for l in lines) + "\n")
            u = dsh_usage(agent)
            self.assertEqual((u.input, u.cache_read, u.output), (800, 384, 197))


class RedactTest(unittest.TestCase):
    SECRET = "sk-test-0123456789abcdef"

    def test_scrub_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "sub").mkdir()
            (root / "a.txt").write_text(f"key={self.SECRET}\n")
            (root / "sub" / "b.bin").write_bytes(b"\x00" + self.SECRET.encode() + b"\x01")
            (root / "clean.txt").write_text("nothing here")
            changed = scrub([root], self.SECRET.encode(), b"[REDACTED]")
            self.assertEqual(sorted(p.name for p in changed), ["a.txt", "b.bin"])
            self.assertEqual((root / "a.txt").read_text(), "key=[REDACTED]\n")
            self.assertNotIn(self.SECRET.encode(), (root / "sub" / "b.bin").read_bytes())

    def test_cli_never_prints_the_key(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "log.txt").write_text(f"Authorization: Bearer {self.SECRET}")
            env = {**os.environ, "TEST_KEY": self.SECRET}
            done = subprocess.run(
                [sys.executable, "-I", str(BENCH / "invbench" / "redact.py"), "TEST_KEY", tmp],
                env=env, capture_output=True, text=True, check=True,
            )
            self.assertNotIn(self.SECRET, done.stdout + done.stderr)
            self.assertIn("1 file(s)", done.stderr)
            self.assertIn("[REDACTED:TEST_KEY]", (Path(tmp) / "log.txt").read_text())


if __name__ == "__main__":
    unittest.main()
