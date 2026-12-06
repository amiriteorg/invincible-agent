"""What an agent did in a trial, the same way for every harness: its tool calls, each with its result.

    calls(trial_dir) -> list[Call]

Read from what the trial wrote under ``<trial>/agent``, in this order of preference:
- Invincible-agent's ``invincible-agent.transcript.jsonl`` (``tool_call`` / ``tool_result``);
- Droid's ``droid.jsonl`` (``tool_call`` / ``tool_result``);
- DeepSeek Harness's ``dsh-events.jsonl`` (``tool/call`` / ``tool/result`` events);
- Harbor's ATIF ``trajectory.json`` (Claude Code, OpenCode, Goose, Terminus 2): each step's
  ``tool_calls`` and its ``observation.results``.
A trial with none of these gives no calls. Standard library only.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterator


@dataclass(frozen=True)
class Call:
    tool: str
    input: str    # the call's arguments as text: a command, a URL, a query, a path
    output: str   # what came back, as text ("" if nothing was recorded)


def _text(value: Any) -> str:
    """Flatten a tool result (string, list of content blocks, dict) into text."""
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "\n".join(_text(v) for v in value)
    if isinstance(value, dict):
        for key in ("text", "content", "output", "value", "result"):
            if key in value:
                return _text(value[key])
        return json.dumps(value, ensure_ascii=False)
    return str(value)


def _args(value: Any) -> str:
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return value
    return json.dumps(value, ensure_ascii=False)


def _lines(path: Path) -> Iterator[dict[str, Any]]:
    with path.open(encoding="utf-8", errors="replace") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                record = json.loads(line)
            except ValueError:
                continue
            if isinstance(record, dict):
                yield record


def _paired(order: list[str], calls: dict[str, tuple[str, str]], results: dict[str, str]) -> list[Call]:
    return [Call(calls[i][0], calls[i][1], results.get(i, "")) for i in order]


def _invincible(path: Path) -> list[Call]:
    order, calls, results = [], {}, {}
    for r in _lines(path):
        if r.get("type") == "tool_call" and r.get("id"):
            order.append(r["id"])
            calls[r["id"]] = (str(r.get("name") or ""), _args(r.get("args")))
        elif r.get("type") == "tool_result" and r.get("id"):
            results[r["id"]] = _text(r.get("content"))
    return _paired(order, calls, results)


def _droid(path: Path) -> list[Call]:
    order, calls, results = [], {}, {}
    for r in _lines(path):
        if r.get("type") == "tool_call" and r.get("id"):
            order.append(r["id"])
            calls[r["id"]] = (str(r.get("toolName") or r.get("toolId") or ""), _args(r.get("parameters")))
        elif r.get("type") == "tool_result" and r.get("id"):
            results[r["id"]] = _text(r.get("value") if "value" in r else r.get("error"))
    return _paired(order, calls, results)


def _dsh(path: Path) -> list[Call]:
    order, calls, results = [], {}, {}
    for r in _lines(path):
        if r.get("kind") != "event":   # notifications repeat the events
            continue
        d = r.get("data") or {}
        body = d.get("data") or {}
        if d.get("type") == "tool/call" and body.get("callId"):
            order.append(body["callId"])
            calls[body["callId"]] = (str(body.get("name") or ""), _args(body.get("arguments")))
        elif d.get("type") == "tool/result":
            message = body.get("message") or {}
            call_id = message.get("toolCallId") or (message.get("source") or {}).get("callId")
            if call_id:
                results[call_id] = _text(message.get("content"))
    return _paired(order, calls, results)


def _atif(path: Path) -> list[Call]:
    try:
        steps = json.loads(path.read_text(encoding="utf-8", errors="replace")).get("steps") or []
    except ValueError:
        return []
    out = []
    for step in steps:
        tool_calls = step.get("tool_calls") or []
        results = (step.get("observation") or {}).get("results") or []
        by_id = {}
        for res in results:
            by_id.setdefault(res.get("source_call_id"), []).append(_text(res.get("content")))
        for i, tc in enumerate(tool_calls):
            own = by_id.get(tc.get("tool_call_id"))
            if own is None:
                # Terminus 2 reports one terminal screen per step, not per call.
                own = by_id.get(None, []) if i == len(tool_calls) - 1 else []
            out.append(Call(str(tc.get("function_name") or ""), _args(tc.get("arguments")), "\n".join(own)))
    return out


def calls(trial_dir: Path) -> list[Call]:
    agent = trial_dir / "agent"
    for name, reader in (
        ("invincible-agent.transcript.jsonl", _invincible),
        ("droid.jsonl", _droid),
        ("dsh-events.jsonl", _dsh),
        ("trajectory.json", _atif),
    ):
        path = agent / name
        if path.is_file():
            return reader(path)
    return []
