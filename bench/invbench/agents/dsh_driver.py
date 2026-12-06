#!/usr/bin/env python3
"""Run one task with DeepSeek Harness through its Python SDK; copied into the task container.

DeepSeek's own benchmark guidance (BENCHMARK.md in deepseek-ai/deepseek-harness) is to drive the
SDK with the ``sdk-minimal`` profile, one fresh workspace and session per task. This does exactly
that, in the container's working directory, and writes what it saw to ``--out-dir``:
``dsh-result.json`` (finish reason, final response, timing) and ``dsh-events.jsonl`` (every event
and notification the SDK returned). Exit status 0 means the harness finished its turn normally.
"""

from __future__ import annotations

import argparse
import dataclasses
import json
import os
import sys
import time
import traceback
from pathlib import Path
from typing import Any


def jsonable(obj: Any) -> Any:
    if hasattr(obj, "model_dump"):
        return obj.model_dump(mode="json")
    if dataclasses.is_dataclass(obj) and not isinstance(obj, type):
        return jsonable(dataclasses.asdict(obj))
    if hasattr(obj, "_asdict"):
        return jsonable(obj._asdict())
    if isinstance(obj, dict):
        return {str(k): jsonable(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [jsonable(v) for v in obj]
    if obj is None or isinstance(obj, (str, int, float, bool)):
        return obj
    if hasattr(obj, "__dict__"):
        return jsonable(vars(obj))
    return repr(obj)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--instruction-file", required=True, type=Path)
    parser.add_argument("--model", required=True)
    parser.add_argument("--provider", default="deepseek-official")
    parser.add_argument("--profile", default="sdk-minimal")
    parser.add_argument("--dsh-home", required=True, type=Path)
    parser.add_argument("--patch", action="append", default=[])
    parser.add_argument("--out-dir", required=True, type=Path)
    parser.add_argument("--session-id", default="invbench-task")
    args = parser.parse_args()

    from deepseek_harness import DeepSeekHarness

    instruction = args.instruction_file.read_text(encoding="utf-8")
    args.out_dir.mkdir(parents=True, exist_ok=True)
    args.dsh_home.mkdir(parents=True, exist_ok=True)
    record: dict[str, Any] = {
        "model": args.model,
        "provider": args.provider,
        "profile": args.profile,
        "patches": args.patch,
        "workspace": os.getcwd(),
    }
    started = time.monotonic()
    status = 1
    try:
        with DeepSeekHarness(
            provider=args.provider,
            model=args.model,
            cwd=os.getcwd(),
            dsh_home=str(args.dsh_home.resolve()),
            profile=args.profile,
            patches=tuple(str(Path(p).resolve()) for p in args.patch),
        ) as harness:
            result = harness.run(instruction, session_id=args.session_id)
        record.update(
            finish_reason=result.finish_reason,
            final_response=result.final_response,
            session_id=result.session_id,
        )
        with (args.out_dir / "dsh-events.jsonl").open("w", encoding="utf-8") as fh:
            for kind, items in (("event", result.events), ("notification", result.notifications)):
                for item in items or []:
                    fh.write(json.dumps({"kind": kind, "data": jsonable(item)}) + "\n")
        status = 0 if result.finish_reason in (None, "completed") else 1
    except Exception as exc:  # recorded for the trial log, then reported as a failed run
        record["error"] = f"{exc.__class__.__name__}: {exc}"
        record["traceback"] = traceback.format_exc()
    record["elapsed_sec"] = round(time.monotonic() - started, 1)
    (args.out_dir / "dsh-result.json").write_text(json.dumps(record, indent=2), encoding="utf-8")
    print(json.dumps({k: record.get(k) for k in ("finish_reason", "error", "elapsed_sec")}))
    return status


if __name__ == "__main__":
    sys.exit(main())
