#!/usr/bin/env python3
"""Invincible-agent's read-out of a Harbor job: what its final events say, beside the verifier's reward.

    python3 -I bench/ia_readout.py <job folder> [<job folder> ...] [--json]

It only reads: nothing in a job is written, and it uses the standard library alone, so it runs isolated (-I) anywhere.
A job folder holds one folder per trial, each with Harbor's ``result.json`` and Invincible-agent's
``agent/invincible-agent.jsonl`` (its ``--json`` events; the last ``final`` line is read).

Per trial:
- the verdict: pass (reward 1, as the rig counts it), fail, or error (no reward: the trial broke before the verifier);
- the run's status (or "no final event" when it was cut off before writing one, "no output" with no events) and turns;
- the done-gate's last ``verify`` (``final.checks``), as a gate state:
  - passed: every check passed, after the last file change;
  - failed: a check failed or checked nothing;
  - stale: a file changed after it, so its checks don't cover the result;
  - none: verify never ran;
- ``tool_errors_by``, ``files_not_parsing`` and the counters ``gate_rounds`` and ``verify_calls``.

Per job: the gate state against the verdict, with the trials whose gate passed while the verifier failed and the
reverse; the endings (statuses); the counters' totals; the tool errors' totals by kind; the trials left with files that
don't parse.
"""

from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
from pathlib import Path
from typing import Any, Iterator

EVENTS = Path("agent") / "invincible-agent.jsonl"
GATES = ("passed", "failed", "stale", "none")
VERDICTS = ("pass", "fail", "error")


def json_lines(path: Path) -> Iterator[dict[str, Any]]:
    """The JSON objects in a JSON-lines file, anything else skipped."""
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


def load_json(path: Path) -> dict[str, Any]:
    try:
        obj = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return obj if isinstance(obj, dict) else {}


def verdict(reward: Any) -> str:
    """As the rig counts a trial (invbench.summarize): a reward of 1 passes; none at all is an error."""
    if reward is None:
        return "error"
    try:
        return "pass" if float(reward) >= 1.0 else "fail"
    except (TypeError, ValueError):
        return "error"


def gate_state(checks: Any) -> str:
    if not isinstance(checks, dict):
        return "none"
    if not checks.get("current", False):
        return "stale"
    if checks.get("failed") or checks.get("unchecked"):
        return "failed"
    return "passed" if checks.get("passed") else "none"


def read_trial(trial_dir: Path) -> dict[str, Any]:
    result = load_json(trial_dir / "result.json")
    events = list(json_lines(trial_dir / EVENTS))
    final = next((e for e in reversed(events) if e.get("type") == "final"), None)
    reward = ((result.get("verifier_result") or {}).get("rewards") or {}).get("reward")
    counters = (final or {}).get("counters") or {}
    raw_checks = (final or {}).get("checks")
    checks = None
    if isinstance(raw_checks, dict):
        checks = {
            "passed": int(raw_checks.get("passed") or 0),
            "failed": len(raw_checks.get("failed") or []),
            "unchecked": len(raw_checks.get("unchecked") or []),
            "current": bool(raw_checks.get("current")),
        }
    if final is not None:
        status = str(final.get("status"))
    else:
        status = "no final event" if events else "no output"
    return {
        "trial": trial_dir.name,
        "task": result.get("task_name") or trial_dir.name.split("__")[0],
        "reward": reward,
        "verdict": verdict(reward),
        "exception": (result.get("exception_info") or {}).get("exception_type"),
        "status": status,
        "turns": final.get("turns") if final else None,
        "gate": gate_state(raw_checks),
        "checks": checks,
        "tool_errors_by": dict((final or {}).get("tool_errors_by") or {}),
        "files_not_parsing": (final or {}).get("files_not_parsing"),
        "gate_rounds": int(counters.get("gate_rounds") or 0),
        "verify_calls": int(counters.get("verify_calls") or 0),
        "counters": {k: v for k, v in counters.items() if isinstance(v, (int, float))},
    }


def is_trial(path: Path) -> bool:
    return path.is_dir() and ((path / "result.json").is_file() or (path / EVENTS).is_file())


def read_job(job_dir: Path) -> dict[str, Any]:
    trials = [read_trial(d) for d in sorted(job_dir.iterdir()) if is_trial(d)]
    against = {g: {v: 0 for v in VERDICTS} for g in GATES}
    counters: Counter[str] = Counter()
    errors: Counter[str] = Counter()
    for t in trials:
        against[t["gate"]][t["verdict"]] += 1
        counters.update(t["counters"])
        errors.update(t["tool_errors_by"])
    verdicts = Counter(t["verdict"] for t in trials)
    return {
        "job": job_dir.name,
        "trials_count": len(trials),
        "passed": verdicts["pass"],
        "failed": verdicts["fail"],
        "errors": verdicts["error"],
        "trials": trials,
        "gate_against_reward": against,
        "gate_passed_verifier_failed": [t["trial"] for t in trials if t["gate"] == "passed" and t["verdict"] == "fail"],
        "gate_failed_verifier_passed": [t["trial"] for t in trials if t["gate"] == "failed" and t["verdict"] == "pass"],
        "endings": dict(Counter(t["status"] for t in trials).most_common()),
        "counter_totals": dict(sorted(counters.items())),
        "tool_errors_totals": dict(sorted(errors.items(), key=lambda kv: (-kv[1], kv[0]))),
        "trials_leaving_files_not_parsing": [t["trial"] for t in trials if t["files_not_parsing"]],
    }


def cell(value: Any) -> str:
    return "–" if value is None or value == "" else str(value).replace("|", "\\|")


def markdown(job: dict[str, Any]) -> str:
    out = [f"# {job['job']}", ""]
    out.append(f"{job['trials_count']} trials: {job['passed']} passed, {job['failed']} failed, {job['errors']} with no reward.")
    out += ["", "## Per trial", "",
            "| Trial | Verdict | Status | Turns | Gate | Checks passed / failed / unchecked | Gate rounds | Verify calls | Tool errors | Files not parsing |",
            "|---|---|---|---|---|---|---|---|---|---|"]
    for t in job["trials"]:
        c = t["checks"]
        checks = f"{c['passed']} / {c['failed']} / {c['unchecked']}" if c else None
        errors = ", ".join(f"{k} {v}" for k, v in sorted(t["tool_errors_by"].items())) or None
        files = ", ".join(t["files_not_parsing"]) if t["files_not_parsing"] else None
        out.append(f"| {cell(t['trial'])} | {t['verdict']} | {cell(t['status'])} | {cell(t['turns'])} | {t['gate']} | {cell(checks)} | {t['gate_rounds']} | {t['verify_calls']} | {cell(errors)} | {cell(files)} |")
    out += ["", "## The gate's last verify against the verifier", "",
            "Gate: passed (every check passed, after the last change), failed (a check failed or checked nothing), stale (a file changed after it), none (verify never ran).",
            "", "| Gate | Verifier passed | Verifier failed | No reward |", "|---|---|---|---|"]
    for g in GATES:
        row = job["gate_against_reward"][g]
        out.append(f"| {g} | {row['pass']} | {row['fail']} | {row['error']} |")
    out += ["", f"- **Gate passed, verifier failed:** {', '.join(job['gate_passed_verifier_failed']) or 'none'}",
            f"- **Gate failed, verifier passed:** {', '.join(job['gate_failed_verifier_passed']) or 'none'}",
            f"- **Left files that don't parse:** {', '.join(job['trials_leaving_files_not_parsing']) or 'none'}"]
    out += ["", "## Endings", "", "| Status | Trials |", "|---|---|"]
    out += [f"| {cell(s)} | {n} |" for s, n in job["endings"].items()]
    out += ["", "## Counters' totals", "", "| Counter | Total |", "|---|---|"]
    out += [f"| {k} | {v} |" for k, v in job["counter_totals"].items()]
    out += ["", "## Tool errors by kind", "", "| Kind | Count |", "|---|---|"]
    out += [f"| {cell(k)} | {v} |" for k, v in job["tool_errors_totals"].items()] or ["| none | 0 |"]
    return "\n".join(out) + "\n"


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Invincible-agent's read-out of Harbor jobs: its final events beside the verifier's reward.")
    parser.add_argument("jobs", nargs="+", type=Path, help="a job folder: one folder per trial")
    parser.add_argument("--json", action="store_true", help="print JSON instead of Markdown")
    args = parser.parse_args(argv)
    for job in args.jobs:
        if not job.is_dir():
            print(f"ia_readout: {job} is not a folder", file=sys.stderr)
            return 2
    jobs = [read_job(job) for job in args.jobs]
    if args.json:
        print(json.dumps({"jobs": jobs}, indent=1))
    else:
        print("\n".join(markdown(job) for job in jobs), end="")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
