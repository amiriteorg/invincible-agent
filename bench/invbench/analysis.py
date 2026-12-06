"""Cross-harness task grid and Invincible-agent failure categories, as Markdown.

    python -m invbench.analysis grid RESULT_JSON... [--target invincible-agent]
    python -m invbench.analysis failures JOB_DIR [--tasks-dir DIR]

``grid`` reads run summaries (``results/*.json``) and prints a pass/fail table, one row per
task and one column per harness, then the target's priority list: tasks it failed while at least
two other harnesses passed.

``failures`` reads one Invincible-agent job and sorts every trial that did not pass into a
category, from the agent's ``final`` JSON line (status, turns, counters, error), Harbor's
exception and the verifier's failing tests (``verifier/ctrf.json``):

- ``cut off at the time limit``: Harbor stopped the agent at the task's timeout (no final line);
- ``turn limit``: status ``max_turns``;
- ``model or API error``: status ``error``;
- ``refused``: status ``refusal``;
- ``said done, tests failed``: status ``done`` but the verifier failed (the failing tests listed);
- ``usage error`` (exit 2) and ``no output`` otherwise.

Standard library only.
"""

from __future__ import annotations

import argparse
import json
import sys
import tomllib
from collections import Counter
from pathlib import Path
from typing import Any

from invbench.summarize import _span_sec
from invbench.usage import iter_json_lines

PASS, FAIL, ERROR = "pass", "fail", "error"
MARK = {PASS: "✓", FAIL: "✗", ERROR: "E"}


# --------------------------------------------------------------------------------------- grid


def outcomes(summary: dict[str, Any]) -> dict[str, str]:
    out = {}
    for t in summary["trials"]:
        if t["passed"]:
            out[t["task"]] = PASS
        else:
            out[t["task"]] = ERROR if t.get("exception") and t.get("reward") is None else FAIL
    return out


def grid(summaries: list[dict[str, Any]], target: str | None = None) -> str:
    names = [s["harness"] for s in summaries]
    results = {s["harness"]: outcomes(s) for s in summaries}
    tasks = sorted({task for r in results.values() for task in r})
    lines = [
        "| Task | " + " | ".join(names) + " | Passed by |",
        "|---|" + "---|" * len(names) + "---|",
    ]
    for task in tasks:
        cells = [MARK.get(results[h].get(task, ""), "–") for h in names]
        n_pass = sum(results[h].get(task) == PASS for h in names)
        lines.append(f"| {task} | " + " | ".join(cells) + f" | {n_pass}/{len(names)} |")
    totals = [sum(v == PASS for v in results[h].values()) for h in names]
    lines.append("| **Passed** | " + " | ".join(f"**{n}**" for n in totals) + " | |")
    out = "\n".join(lines) + "\n\n✓ passed, ✗ failed, E error before verification, – not run.\n"
    if target and target in results:
        priority = []
        for task in tasks:
            if results[target].get(task) == PASS:
                continue
            rivals = [h for h in names if h != target and results[h].get(task) == PASS]
            if len(rivals) >= 2:
                priority.append((task, rivals))
        out += (
            f"\n### {target}: failed while two or more rivals passed ({len(priority)} tasks)\n\n"
            "| Task | Passed by |\n|---|---|\n"
        )
        for task, rivals in sorted(priority, key=lambda p: (-len(p[1]), p[0])):
            out += f"| {task} | {len(rivals)}: {', '.join(rivals)} |\n"
        only = [
            task for task in tasks
            if results[target].get(task) == PASS
            and not any(results[h].get(task) == PASS for h in names if h != target)
        ]
        out += f"\nPassed only by {target}: {', '.join(only) if only else 'none'}.\n"
    return out


# --------------------------------------------------------------------------------------- failures


def failing_tests(trial_dir: Path) -> list[str]:
    ctrf = trial_dir / "verifier" / "ctrf.json"
    try:
        tests = json.loads(ctrf.read_text())["results"]["tests"]
    except (OSError, ValueError, KeyError, TypeError):
        return []
    return [t.get("name", "?").split("::")[-1] for t in tests if t.get("status") == "failed"]


def task_timeouts(tasks_dir: Path) -> dict[str, float]:
    out = {}
    for toml_path in tasks_dir.glob("*/*/task.toml"):
        try:
            out[toml_path.parent.name] = float(
                tomllib.loads(toml_path.read_text()).get("agent", {}).get("timeout_sec") or 0
            )
        except (OSError, ValueError):
            continue
    return out


def classify(trial_dir: Path, timeout: float | None) -> dict[str, Any]:
    res = json.loads((trial_dir / "result.json").read_text())
    reward = ((res.get("verifier_result") or {}).get("rewards") or {}).get("reward")
    exc = (res.get("exception_info") or {}).get("exception_type")
    events = list(iter_json_lines(trial_dir / "agent" / "invincible-agent.jsonl"))
    final = next((e for e in reversed(events) if e.get("type") == "final"), None)
    turns = final.get("turns") if final else sum(1 for e in events if e.get("type") == "usage")
    status = final.get("status") if final else None
    counters = {k: v for k, v in ((final or {}).get("counters") or {}).items() if v and k != "tool_calls"}
    tool_calls = ((final or {}).get("counters") or {}).get("tool_calls")
    if final is None and exc == "AgentTimeoutError":
        category = "cut off at the time limit"
    elif status == "max_turns":
        category = "turn limit"
    elif status in ("error",):
        category = "model or API error"
    elif status == "refusal":
        category = "refused"
    elif status == "timeout":
        category = "cut off at the time limit"
    elif status == "done":
        category = "said done, tests failed"
    elif final is None and not events:
        category = "no output"
    elif final is None:
        category = "cut off at the time limit" if exc else "no final line"
    else:
        category = f"status {status}"
    agent = res.get("agent_execution") or {}
    return {
        "task": res.get("task_name"),
        "reward": reward,
        "category": category,
        "status": status,
        "exception": exc,
        "turns": turns,
        "tool_calls": tool_calls,
        "agent_sec": _span_sec(agent),
        "timeout_sec": timeout,
        "counters": counters,
        "error": ((final or {}).get("error") or "").splitlines()[0][:160] if final and final.get("error") else "",
        "failing_tests": failing_tests(trial_dir),
    }


def failures(job_dir: Path, tasks_dir: Path) -> str:
    timeouts = task_timeouts(tasks_dir)
    rows = []
    for trial_dir in sorted(p for p in job_dir.iterdir() if (p / "result.json").is_file()):
        row = classify(trial_dir, None)
        row["timeout_sec"] = timeouts.get(row["task"])
        if row["reward"] is None or float(row["reward"]) < 1.0:
            rows.append(row)
    cats = Counter(r["category"] for r in rows)
    counter_totals: Counter[str] = Counter()
    for r in rows:
        counter_totals.update(r["counters"])
    out = [f"### Invincible-agent: {len(rows)} tasks not passed, by category\n\n",
           "| Category | Tasks |\n|---|---|\n"]
    for cat, n in cats.most_common():
        out.append(f"| {cat} | {n} |\n")
    if counter_totals:
        out.append("\nCounters summed over these tasks (non-zero, besides tool calls): "
                   + ", ".join(f"{k} {v}" for k, v in counter_totals.most_common()) + ".\n")
    out += ["\n| Task | Category | Turns | Agent time / limit | Counters | Failing tests or error |\n",
            "|---|---|---|---|---|---|\n"]
    for r in sorted(rows, key=lambda r: (r["category"], r["task"] or "")):
        limit = f"{int((r['agent_sec'] or 0) // 60)}m / {int((r['timeout_sec'] or 0) // 60)}m"
        counters = ", ".join(f"{k} {v}" for k, v in sorted(r["counters"].items())) or ""
        detail = r["error"] or ", ".join(r["failing_tests"][:4])
        if len(r["failing_tests"]) > 4:
            detail += f" (+{len(r['failing_tests']) - 4})"
        out.append(f"| {r['task']} | {r['category']} | {r['turns']} | {limit} | {counters} | {detail} |\n")
    return "".join(out)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="cmd", required=True)
    g = sub.add_parser("grid")
    g.add_argument("results", type=Path, nargs="+")
    g.add_argument("--target", default="invincible-agent")
    f = sub.add_parser("failures")
    f.add_argument("job_dir", type=Path)
    f.add_argument("--tasks-dir", type=Path, default=Path("/srv/invincible-bench/home/.cache/harbor/tasks"))
    args = parser.parse_args(argv)
    if args.cmd == "grid":
        summaries = [json.loads(p.read_text()) for p in args.results]
        sys.stdout.write(grid(summaries, args.target))
    else:
        sys.stdout.write(failures(args.job_dir, args.tasks_dir))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
