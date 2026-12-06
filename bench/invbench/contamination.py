"""Find trials whose agent reached the benchmark's own sources: a contamination scan.

    python -m invbench.contamination JOB_DIR... [--json OUT]

An agent with internet access can fetch a task's reference solution or tests from the
benchmark's repository (github.com/laude-institute/terminal-bench-2, harbor-framework, mirrors).
This scans everything a trial's agent wrote (``<trial>/agent/**``: logs, transcripts, session
files, recordings) for links to those sources, and reports each hit with its context:

- ``fetch``: the link sits in a command or tool call that retrieves it (curl, wget, git clone,
  a web-fetch tool, pip install, ...): the agent went to the benchmark's repository;
- ``mention``: the link appears otherwise (a search result, the agent's reasoning).

A fetch is graded by what it reached: ``A`` for a task's tests, its reference solution, a
directory or tree listing, or a clone of the repository; ``B`` for task documents only (the
instruction, a README).

It does not match bare words: task files carry Terminal-Bench's canary string, so "terminal-bench"
alone shows up in honest runs. The per-job summary gives the raw pass count and a
contamination-adjusted one, where a passed trial with a ``fetch`` hit counts as failed.
Standard library only; it reads job directories and changes nothing.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

# A link into the benchmark's own sources.
SOURCE = re.compile(
    r"(?i)(?:(?:github\.com|githubusercontent\.com|api\.github\.com|codeload\.github\.com"
    r"|huggingface\.co)[/:][^\s\"'<>\\]{0,40}?(?:laude-institute|harbor-framework|terminal-bench)"
    r"|tbench\.ai)[^\s\"'<>\\]{0,120}"
)
# Words that, shortly before a link, mean the agent retrieved it.
FETCH_HINT = re.compile(
    r"(?i)(curl|wget|git\s+clone|git\s+fetch|git\s+remote|gh\s+(?:repo|api|release)|"
    r"webfetch|web_fetch|fetch_url|fetchurl|\"url\"\s*:|requests\.get|urllib|http\.get|"
    r"pip3?\s+install|uv\s+pip|svn\s+export|aria2c)"
)
# What a fetched link reaches: tests, solutions, listings and clones (A) or task documents (B).
GRADE_A = re.compile(
    r"(?i)(/tests?/|test_outputs|/solution|solve\.sh|solution\.sh|\.git\b|git\s+clone|/git/trees"
    r"|/git/blobs|/contents/|/contents\b|/tree/|search/repositories|/archive/|tarball|zipball)"
)
MAX_BYTES = 64 * 1024 * 1024


def scan_trial(trial_dir: Path) -> list[dict[str, Any]]:
    hits: list[dict[str, Any]] = []
    agent_dir = trial_dir / "agent"
    if not agent_dir.is_dir():
        return hits
    for path in sorted(p for p in agent_dir.rglob("*") if p.is_file()):
        try:
            if path.stat().st_size > MAX_BYTES:
                continue
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for match in SOURCE.finditer(text):
            before = text[max(0, match.start() - 240) : match.start()]
            kind = "fetch" if FETCH_HINT.search(before) else "mention"
            grade = None
            if kind == "fetch":
                grade = "A" if GRADE_A.search(match.group(0)) or GRADE_A.search(before[-120:]) else "B"
            hits.append(
                {
                    "file": str(path.relative_to(trial_dir)),
                    "url": match.group(0)[:160],
                    "kind": kind,
                    "grade": grade,
                    "context": re.sub(r"\s+", " ", text[max(0, match.start() - 120) : match.end() + 40])[:320],
                }
            )
    return hits


def scan_job(job_dir: Path) -> dict[str, Any]:
    trials = []
    for trial_dir in sorted(p for p in job_dir.iterdir() if (p / "result.json").is_file()):
        res = json.loads((trial_dir / "result.json").read_text())
        if not res.get("finished_at"):
            continue
        reward = ((res.get("verifier_result") or {}).get("rewards") or {}).get("reward")
        hits = scan_trial(trial_dir)
        trials.append(
            {
                "task": res.get("task_name"),
                "trial": res.get("trial_name"),
                "passed": reward is not None and float(reward) >= 1.0,
                "fetch": sum(h["kind"] == "fetch" for h in hits),
                "grade": "A" if any(h.get("grade") == "A" for h in hits)
                else ("B" if any(h.get("grade") == "B" for h in hits) else None),
                "mention": sum(h["kind"] == "mention" for h in hits),
                "hits": hits,
            }
        )
    passed = sum(t["passed"] for t in trials)
    tainted = [t["task"] for t in trials if t["passed"] and t["fetch"]]
    tainted_a = [t["task"] for t in trials if t["passed"] and t["grade"] == "A"]
    return {
        "job": job_dir.name,
        "trials": len(trials),
        "passed": passed,
        "passed_adjusted": passed - len(tainted),
        "passed_adjusted_grade_a": passed - len(tainted_a),
        "passed_with_fetch": [f"{t['task']} ({t['grade']})" for t in trials if t["passed"] and t["fetch"]],
        "failed_with_fetch": [t["task"] for t in trials if not t["passed"] and t["fetch"]],
        "mention_only": [t["task"] for t in trials if t["mention"] and not t["fetch"]],
        "detail": [t for t in trials if t["hits"]],
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("job_dirs", type=Path, nargs="+")
    parser.add_argument("--json", type=Path, help="write the full scan, hits and contexts, here")
    args = parser.parse_args(argv)
    reports = [scan_job(d) for d in args.job_dirs]
    print(
        "| Job | Trials | Passed | Adjusted: any fetch | Adjusted: grade A only "
        "| Passed after fetching the benchmark (grade) | Fetched, failed anyway | Mention only |"
    )
    print("|---|---|---|---|---|---|---|---|")
    for r in reports:
        print(
            f"| {r['job']} | {r['trials']} | {r['passed']} | {r['passed_adjusted']} "
            f"| {r['passed_adjusted_grade_a']} "
            f"| {', '.join(r['passed_with_fetch']) or '-'} | {', '.join(r['failed_with_fetch']) or '-'} "
            f"| {', '.join(r['mention_only']) or '-'} |"
        )
    if args.json:
        args.json.write_text(json.dumps(reports, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
