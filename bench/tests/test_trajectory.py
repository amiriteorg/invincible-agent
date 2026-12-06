"""Tests for invbench.trajectory: every harness's tool calls, paired with their results."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from invbench.trajectory import calls  # noqa: E402


def write(trial: Path, name: str, lines) -> None:
    (trial / "agent").mkdir(parents=True, exist_ok=True)
    path = trial / "agent" / name
    if isinstance(lines, (dict, list)) and name.endswith(".json"):
        path.write_text(json.dumps(lines))
    else:
        path.write_text("\n".join(json.dumps(l) for l in lines) + "\n")


class TrajectoryTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.trial = Path(self._tmp.name) / "t"

    def tearDown(self):
        self._tmp.cleanup()

    def test_invincible_agent(self):
        write(self.trial, "invincible-agent.transcript.jsonl", [
            {"type": "tool_call", "id": "c1", "name": "bash", "args": {"command": "ls /app"}},
            {"type": "model_response", "text": "x"},
            {"type": "tool_result", "id": "c1", "content": "a.txt\n[exit code 0]"},
        ])
        (c,) = calls(self.trial)
        self.assertEqual((c.tool, json.loads(c.input)["command"], c.output), ("bash", "ls /app", "a.txt\n[exit code 0]"))

    def test_droid(self):
        write(self.trial, "droid.jsonl", [
            {"type": "tool_call", "id": "d1", "toolName": "Execute", "parameters": {"command": "pwd"}},
            {"type": "tool_result", "id": "d1", "value": "/app"},
            {"type": "tool_call", "id": "d2", "toolName": "WebSearch", "parameters": {"query": "x"}},
            {"type": "tool_result", "id": "d2", "isError": True, "error": {"type": "tool_error", "message": "needs a Factory login"}},
        ])
        a, b = calls(self.trial)
        self.assertEqual((a.tool, a.output), ("Execute", "/app"))
        self.assertIn("Factory login", b.output)

    def test_dsh_counts_events_not_notifications(self):
        call = {"type": "tool/call", "data": {"callId": "k1", "name": "bash", "arguments": "{\"command\": \"echo hi\"}"}}
        result = {"type": "tool/result", "data": {"message": {"role": "tool", "toolCallId": "k1",
                                                               "content": [{"type": "text", "text": "hi"}]}}}
        write(self.trial, "dsh-events.jsonl", [
            {"kind": "event", "data": call},
            {"kind": "notification", "data": {"method": "session.event", "payload": {"event": call}}},
            {"kind": "event", "data": result},
        ])
        (c,) = calls(self.trial)
        self.assertEqual((c.tool, json.loads(c.input)["command"], c.output), ("bash", "echo hi", "hi"))

    def test_atif_pairs_by_call_id_and_terminus_by_step(self):
        write(self.trial, "trajectory.json", {"steps": [
            {"tool_calls": [{"tool_call_id": "x1", "function_name": "WebFetch", "arguments": {"url": "https://example.org"}},
                            {"tool_call_id": "x2", "function_name": "Bash", "arguments": {"command": "ls"}}],
             "observation": {"results": [{"source_call_id": "x2", "content": "b"},
                                         {"source_call_id": "x1", "content": [{"type": "text", "text": "page"}]}]}},
            {"tool_calls": [{"tool_call_id": "t1", "function_name": "bash_command", "arguments": {"keystrokes": "pwd\n"}}],
             "observation": {"results": [{"content": "New Terminal Output:\n/app"}]}},
        ]})
        a, b, t = calls(self.trial)
        self.assertEqual((a.tool, a.output, b.output), ("WebFetch", "page", "b"))
        self.assertEqual((t.tool, t.output), ("bash_command", "New Terminal Output:\n/app"))

    def test_nothing_readable(self):
        (self.trial / "agent").mkdir(parents=True)
        (self.trial / "agent" / "log.txt").write_text("hello")
        self.assertEqual(calls(self.trial), [])


if __name__ == "__main__":
    unittest.main()
