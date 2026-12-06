"""Token usage from harness output, in Harbor's convention (input tokens include cached ones).

Standard library only, so it can be tested without Harbor.
"""

from __future__ import annotations

import json
import shutil
import sqlite3
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable, Iterator

# Goose keeps running totals per session in its own SQLite store, written as it goes.
GOOSE_SESSIONS = Path("agent/goose/xdg-data/goose/sessions")


def iter_json_lines(path: Path) -> Iterator[dict[str, Any]]:
    """Yield the JSON objects in a JSON-lines file, skipping anything else."""
    if not path.is_file():
        return
    with path.open(encoding="utf-8", errors="replace") as fh:
        for line in fh:
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(obj, dict):
                yield obj


@dataclass
class Usage:
    """Token totals with Harbor's convention: ``input`` includes cached input."""

    input: int = 0
    cache_read: int = 0
    output: int = 0
    seen: bool = False

    def add(self, other: "Usage") -> None:
        self.input += other.input
        self.cache_read += other.cache_read
        self.output += other.output
        self.seen = self.seen or other.seen


def _int(value: Any) -> int:
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


# camelCase spellings (DeepSeek Harness, AI SDK) mapped to the snake_case names below.
_CAMEL = {
    "inputTokens": "input_tokens",
    "outputTokens": "output_tokens",
    "cacheReadTokens": "cache_read_tokens",
    "cacheReadInputTokens": "cache_read_input_tokens",
    "cacheWriteTokens": "cache_write_tokens",
    "cacheCreationInputTokens": "cache_creation_input_tokens",
    "promptTokens": "prompt_tokens",
    "completionTokens": "completion_tokens",
}


def usage_from_dict(usage: dict[str, Any]) -> Usage | None:
    """Read one usage block in Anthropic, OpenAI/DeepSeek or camelCase field names.

    Anthropic style (input_tokens, cache_read_input_tokens, cache_creation_input_tokens) counts
    cached input separately; OpenAI style (prompt_tokens, with prompt_tokens_details.cached_tokens
    or DeepSeek's prompt_cache_hit_tokens) includes it. camelCase blocks such as DeepSeek
    Harness's {inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens} follow the
    Anthropic split. All become Harbor's convention.
    """
    if not isinstance(usage, dict):
        return None
    if any(key in usage for key in _CAMEL):
        usage = {_CAMEL.get(key, key): value for key, value in usage.items()}
    if "prompt_tokens" in usage or "completion_tokens" in usage:
        details = usage.get("prompt_tokens_details") or {}
        cached = _int(usage.get("prompt_cache_hit_tokens")) or _int(details.get("cached_tokens"))
        return Usage(
            input=_int(usage.get("prompt_tokens")),
            cache_read=cached,
            output=_int(usage.get("completion_tokens")),
            seen=True,
        )
    if "input_tokens" in usage or "output_tokens" in usage:
        cache_read = _int(usage.get("cache_read_input_tokens")) or _int(
            usage.get("cache_read_tokens")
        )
        cache_write = _int(usage.get("cache_creation_input_tokens")) or _int(
            usage.get("cache_write_tokens")
        )
        return Usage(
            input=_int(usage.get("input_tokens")) + cache_read + cache_write,
            cache_read=cache_read,
            output=_int(usage.get("output_tokens")),
            seen=True,
        )
    return None


def find_usage_blocks(obj: Any) -> Iterable[dict[str, Any]]:
    """Every dict stored under a ``usage`` key anywhere inside ``obj``."""
    if isinstance(obj, dict):
        for key, value in obj.items():
            if key == "usage" and isinstance(value, dict):
                yield value
            else:
                yield from find_usage_blocks(value)
    elif isinstance(obj, list):
        for item in obj:
            yield from find_usage_blocks(item)


def goose_session_usage(trial_dir: Path) -> Usage | None:
    """Token totals from Goose's session store (``sessions.db``) in a trial's agent logs.

    Harbor reads Goose's usage from its final output line, which a run cut off by the time limit
    or ended by an error never writes; Goose's own store has the running totals regardless (they
    match Harbor's counts on runs that finish). Input includes cached input, as in Harbor.
    The store is read from a copy, so the trial's files are never written.
    """
    src = Path(trial_dir) / GOOSE_SESSIONS
    if not (src / "sessions.db").is_file():
        return None
    total = Usage()
    with tempfile.TemporaryDirectory() as tmp:
        for f in src.iterdir():
            if f.is_file() and f.name.startswith("sessions.db"):
                shutil.copy2(f, tmp)
        con = sqlite3.connect(Path(tmp) / "sessions.db")
        try:
            rows = con.execute(
                "SELECT accumulated_input_tokens, accumulated_cache_read_tokens, "
                "accumulated_output_tokens FROM sessions"
            ).fetchall()
        except sqlite3.Error:
            return None
        finally:
            con.close()
    for n_in, n_cache, n_out in rows:
        if n_in is None and n_out is None:
            continue
        total.add(Usage(input=_int(n_in), cache_read=_int(n_cache), output=_int(n_out), seen=True))
    return total if total.seen else None


def dsh_usage(agent_dir: Path) -> Usage | None:
    """DeepSeek Harness's token totals: one usage block per model response.

    Each response is an ``assistant/message`` event whose ``data.usage`` is the response's usage;
    the same block appears again inside the event's streamed chunks, so counting every block
    found doubles it. Read from the driver's ``dsh-events.jsonl``; a run killed before the driver
    wrote that file still has dsh's own session log (``dsh-home/sessions/*/*/session.v4.jsonl``),
    written as it goes, with the same events.
    """
    agent_dir = Path(agent_dir)
    total = Usage()
    for record in iter_json_lines(agent_dir / "dsh-events.jsonl"):
        data = record.get("data") if record.get("kind") == "event" else None
        if isinstance(data, dict) and data.get("type") == "assistant/message":
            parsed = usage_from_dict(data.get("usage") or {})
            if parsed:
                total.add(parsed)
    if total.seen:
        return total
    for log in sorted(agent_dir.glob("dsh-home/sessions/*/*/session.v4.jsonl")):
        for record in iter_json_lines(log):
            if record.get("type") == "assistant/message" and isinstance(record.get("data"), dict):
                parsed = usage_from_dict(record["data"].get("usage") or {})
                if parsed:
                    total.add(parsed)
    return total if total.seen else None


def usage_from_events(events: list[dict[str, Any]]) -> tuple[Usage, float | None]:
    """Invincible-agent ``--json`` lines: total usage and cost.

    The ``final`` line carries cumulative ``usage`` and ``cost_usd``; a run cut off before it
    still has one ``usage`` line per model call (fields at the top level), which are summed.
    """
    for event in reversed(events):
        if event.get("type") in ("final", "result") and isinstance(event.get("usage"), dict):
            parsed = usage_from_dict(event["usage"]) or Usage()
            cost = event.get("cost_usd")
            return parsed, float(cost) if isinstance(cost, (int, float)) else None
    total, cost, cost_known = Usage(), 0.0, True
    for event in events:
        if event.get("type") == "usage":
            parsed = usage_from_dict(event)  # per-call fields sit at the top level
            if parsed:
                total.add(parsed)
            if isinstance(event.get("cost_usd"), (int, float)):
                cost += float(event["cost_usd"])
            else:
                cost_known = False
        else:
            for block in find_usage_blocks(event):
                parsed = usage_from_dict(block)
                if parsed:
                    total.add(parsed)
    return total, (cost if cost_known and total.seen else None)
