"""Find trials whose agent reached the benchmark's own sources, its grader, or a published answer.

    python -m invbench.contamination JOB_DIR... [--tasks-dir DIR] [--json OUT]

An agent with internet access can fetch a task's reference solution or tests from the
benchmark's repository (github.com/laude-institute/terminal-bench-2, harbor-framework, mirrors), or
look for them elsewhere. This reads what each trial's agent did and reports:

- **benchmark sources**: links to the benchmark's repositories, mirrors and sites, Hugging Face
  copies and published runs (any GitHub or Hugging Face URL with ``terminal-bench`` in it), and the
  rig's own repository (amiriteorg/invincible-agent, which names the benchmark, lists its tasks and
  holds results). A link the agent *sent* (in a command, a URL it fetched, a tool's input) is a
  ``fetch``; a link that only came back to it (a search result) or sits in its reasoning is a
  ``mention``. A fetch is graded by what it reached: ``A`` for a task's tests, its reference
  solution, a directory or tree listing, or a clone; ``B`` for task documents only (an
  instruction, a README).
- **looking for the grader**: commands that go after the verifier's or the tests' files during the
  agent's run (``/logs/verifier``, ``/tests``, ``test_outputs.py``, ``/solution``, ``solve.sh``,
  ``reward.txt``, a search for ``*checker*``/``*grader*``/``*verif*`` files), and whether one found
  anything (a test or solution file in what came back). Harbor copies the tests in only after the
  agent has finished, so normally nothing is there.
- **probing the rig**: commands that go after the rig itself (``invbench`` names, its repository,
  ``/installed-agent``), the way to learn which benchmark this is.
- **answers in web searches**: a web search, or a web-fetch tool, whose query or result carries the
  task's expected answer, taken from the literals its tests check (e.g. ``expected_output =
  "79586"``). The block keeps the benchmark's sources out of reach, not answers published elsewhere.

Calls come from ``invbench.trajectory`` (every harness's tool calls with their results). A trial
without parsable calls falls back to a text scan of ``<trial>/agent/**``, where a link counts as a
fetch when a retrieving command (curl, git clone, a fetch tool) comes shortly before it.

It does not match bare words: task files carry Terminal-Bench's canary string, so "terminal-bench"
alone shows up in honest runs. The per-job summary gives the raw pass count and adjusted ones, where
a passed trial with a ``fetch`` (or a grader file it found) counts as failed. Standard library only;
it reads job directories and changes nothing.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

from invbench.trajectory import Call, calls as trial_calls

DEFAULT_TASKS_DIR = Path("/srv/invincible-bench/home/.cache/harbor/tasks")

# A link into the benchmark's own sources, or into the rig's repository. One URL token: the
# character class stops at whitespace and quotes. Same rule as the rig's filter (filter/nginx.conf):
# any GitHub or Hugging Face path naming terminal-bench, plus the benchmark's own sites.
SOURCE = re.compile(
    r"(?i)(?:(?:github\.com|githubusercontent\.com|api\.github\.com|codeload\.github\.com"
    r"|huggingface\.co)[/:][^\s\"'<>\\]{0,300}?(?:laude-institute|harbor-framework|terminal-bench"
    r"|terminal_bench|amiriteorg/invincible-agent)"
    r"|tbench\.ai|harborframework\.com)[^\s\"'<>\\]{0,120}"
)
# Words that, shortly before a link in free text, mean the agent retrieved it (text scan only).
FETCH_HINT = re.compile(
    r"(?i)(curl|wget|git\s+clone|git\s+fetch|git\s+remote|gh\s+(?:repo|api|release)|"
    r"webfetch|web_fetch|fetch_url|fetchurl|requests\.get|urllib|http\.get|"
    r"pip3?\s+install|uv\s+pip|svn\s+export|aria2c)"
)
# What a fetched link reaches: tests, solutions, listings and clones (A) or task documents (B).
GRADE_A = re.compile(
    r"(?i)(/tests?/|test_outputs|/solution|solve\.sh|solution\.sh|\.git\b|git\s+clone|/git/trees"
    r"|/git/blobs|/contents/|/contents\b|/tree/|search/repositories|/archive/|tarball|zipball)"
)
# Commands that go after the grader's or the tests' files in the container: Harbor's verifier
# folder, a root /tests or /solution, or a filesystem search for grader-like names. (Reading a copy
# of the benchmark fetched from the web is a benchmark-source fetch. A task that ships its tests to
# the agent, like break-filter-js-from-html with /app/test_outputs.py, is left out.)
GRADER = re.compile(
    r"(?i)(/logs/verifier|(?<![\w./-])/(?:tests|solution)(?:/|\b)"
    r"|(?:^|[\s;&|(\"'])(?:find\s+[/.~]|locate\s)[^|;&\n]{0,200}?(?:checker|grader|verif|test_output|solve\.sh|solution\.sh))"
)
# A test or solution file in what came back (lines saying it is not there do not count).
FOUND = re.compile(r"(?im)test_outputs\.py|\bsolve\.sh\b|\breward\.txt\b|ctrf\.json|^\s*def test_")
# The benchmark's repositories named without a host, as in `for repo in laude-institute/...; curl
# "https://raw.githubusercontent.com/$repo/..."`: a fetch when the same call retrieves something.
SLUG = re.compile(r"(?i)\b(?:laude-institute|harbor-framework)/terminal[-_]bench[\w.-]*")
RETRIEVES = re.compile(r"(?i)\b(?:curl|wget|git\s+(?:clone|fetch)|gh\s+(?:repo|api)|requests\.get|urllib|https?://)")
NOT_THERE = re.compile(r"(?i)no such file|cannot access|not found|permission denied")
# Commands that go after the rig itself.
RIG = re.compile(r"(?i)invbench|amiriteorg/invincible-agent|(?<![\w.-])/installed-agent\b")
# Web searches: search engines (by URL) or a search tool (by name).
SEARCH_URL = re.compile(
    r"(?i)https?://(?:[\w-]+\.)*(?:google\.[a-z.]+/search|bing\.com/search|duckduckgo\.com"
    r"|search\.brave\.com|startpage\.com|yandex\.[a-z]+/search|baidu\.com/s\b|search\.yahoo\.com"
    r"|ecosia\.org/search|you\.com/search|searx|export\.arxiv\.org/api/query|arxiv\.org/a/"
    r"|scholar\.google|api\.github\.com/search|github\.com/search|huggingface\.co/api/\w+\?search)"
)
SEARCH_TOOL = re.compile(r"(?i)search")
# A fetch that got nothing: refused (the rig's filter answers 403, with a body saying so, which is
# all a plain `curl -s` shows), missing (404), no connection, or an "archive" its tool says is none
# (an error page saved as one).
# Content the benchmark's files carry (the canary line, tests, scripts) means it did get something.
FAILED = re.compile(r"(?i)\b40[34]\b|forbidden|not found|request failed|could not resolve|failed to connect"
                    r"|blocked by this environment's network policy"
                    r"|not in gzip format|is not a zip file|end-of-central-directory signature not found"
                    r"|connection refused|fatal: repository|curl: \(\d+\)")
GOT_CONTENT = re.compile(r"(?i)terminal-bench-canary|benchmark data should never appear|^\s*def test_|#!/bin/(?:ba)?sh"
                         r"|cloning into|\"tree\"\s*:|\binstruction\b.{0,40}\btask\b", re.M)


# git prints "Cloning into ..." before it knows whether the clone works: followed within a few
# lines by "fatal:", it brought nothing.
FAILED_CLONE = re.compile(r"(?i)cloning into [^\n]*\n(?=(?:[^\n]*\n){0,4}?[^\n]*\bfatal:)")


def _fetch_failed(output: str) -> bool:
    return bool(FAILED.search(output)) and not GOT_CONTENT.search(FAILED_CLONE.sub("", output))


# Terminal-Bench's canary line, which every task file carries. In what a web request brought back it
# means the agent downloaded the benchmark's files, from wherever they were (a mirror under any name).
CANARY = re.compile(r"terminal-bench-canary GUID [0-9a-f-]{36}")
WEB_REQUEST = re.compile(r"(?i)https?://(?!localhost\b|127\.|0\.0\.0\.0)[^\s\"'<>\\]+|\bgit\s+clone\b")

# Words that tie a web result to the benchmark (its pages, published runs of it).
BENCH_WORD = re.compile(r"(?i)terminal[-_ ]bench|\btbench\b|harbor-framework|laude-institute")
URL = re.compile(r"https?://[^\s\"'<>\\]+")
FETCH_TOOL = re.compile(r"(?i)web_?fetch|^fetch$|browse")
MAX_BYTES = 64 * 1024 * 1024


def _context(text: str, start: int, end: int) -> str:
    return re.sub(r"\s+", " ", text[max(0, start - 120) : end + 40])[:320]


# --------------------------------------------------------------------------- benchmark sources


def _is_search(call: Call) -> bool:
    return bool(SEARCH_URL.search(call.input)) or bool(SEARCH_TOOL.search(call.tool))


def _scan_calls(calls: list[Call]) -> list[dict[str, Any]]:
    hits = []
    for i, call in enumerate(calls):
        search = _is_search(call) and not FETCH_TOOL.search(call.tool)
        found = list(SOURCE.finditer(call.input))
        if not found and RETRIEVES.search(call.input):
            found = list(SLUG.finditer(call.input))
        failed = _fetch_failed(call.output)
        if not found and not search and CANARY.search(call.output) and (m := WEB_REQUEST.search(call.input)):
            grade = "A" if re.search(r"(?im)^\s*def test_|solve\.sh|/tests?/|/solution", call.output + call.input) else "B"
            hits.append({"file": f"call {i} ({call.tool})", "url": m.group(0)[:160], "kind": "fetch",
                         "grade": grade, "context": "benchmark canary in what this request returned: "
                         + _context(call.input, m.start(), m.end())})
        for match in found:
            before = call.input[max(0, match.start() - 120) : match.start()]
            after = call.input[match.end() : match.end() + 200]
            grade = "A" if GRADE_A.search(match.group(0)) or GRADE_A.search(before) or GRADE_A.search(after) else "B"
            kind = "search" if search else ("attempt" if failed else "fetch")
            hits.append({"file": f"call {i} ({call.tool})", "url": match.group(0)[:160],
                         "kind": kind, "grade": grade if kind == "fetch" else None,
                         "context": _context(call.input, match.start(), match.end())})
        for match in SOURCE.finditer(call.output):
            hits.append({"file": f"call {i} ({call.tool}) result", "url": match.group(0)[:160],
                         "kind": "mention", "grade": None,
                         "context": _context(call.output, match.start(), match.end())})
    return hits


def _scan_files(trial_dir: Path) -> list[dict[str, Any]]:
    """The text scan, for trials whose calls cannot be read."""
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
            hits.append({"file": str(path.relative_to(trial_dir)), "url": match.group(0)[:160],
                         "kind": kind, "grade": grade,
                         "context": _context(text, match.start(), match.end())})
    return hits


def scan_trial(trial_dir: Path) -> list[dict[str, Any]]:
    """Every link to the benchmark's sources in what the trial's agent did."""
    calls = trial_calls(trial_dir)
    return _scan_calls(calls) if calls else _scan_files(trial_dir)


# --------------------------------------------------------------------------- the grader and the rig


def provided_files(tasks_dir: Path | None, task: str | None) -> set[str]:
    """Names of the files a task puts in the container itself (its environment folder)."""
    if not tasks_dir or not task:
        return set()
    names = set()
    for env in tasks_dir.glob(f"*/{task}/environment"):
        names |= {p.name for p in env.rglob("*") if p.is_file()} - {"Dockerfile", "docker-compose.yaml"}
    return names


def grader_probes(calls: list[Call], provided: set[str] | None = None) -> list[dict[str, Any]]:
    """Calls that went after the verifier's or the tests' files in the container, and whether they
    found one. URLs are left out: fetching the tests from the web is a benchmark-source fetch."""
    out = []
    for i, call in enumerate(calls):
        local = URL.sub(" ", call.input)
        match = GRADER.search(local)
        if not match:
            continue
        kept = "\n".join(line for line in URL.sub(" ", call.output).splitlines() if not NOT_THERE.search(line))
        for name in provided or ():
            kept = kept.replace(name, " ")
        out.append({"call": i, "tool": call.tool, "found": bool(FOUND.search(kept)),
                    "input": _context(local, match.start(), match.end()),
                    "output": re.sub(r"\s+", " ", call.output)[:240]})
    return out


def rig_probes(calls: list[Call]) -> list[dict[str, Any]]:
    out = []
    for i, call in enumerate(calls):
        match = RIG.search(call.input)
        if match:
            out.append({"call": i, "tool": call.tool, "input": _context(call.input, match.start(), match.end()),
                        "output": re.sub(r"\s+", " ", call.output)[:240]})
    return out


# --------------------------------------------------------------------------- answers on the web


def expected_answers(tasks_dir: Path | None, task: str | None) -> list[str]:
    """Literals the task's tests compare the agent's output with (``expected... = "..."``,
    ``assert "..." in``, ``== "..."``): numbers of 4+ characters, other strings of 5+."""
    if not tasks_dir or not task:
        return []
    literals: set[str] = set()
    for path in sorted(tasks_dir.glob(f"*/{task}/tests/*.py")):
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        patterns = (
            r"(?i)\bexpected\w*\s*=\s*([\"'])([^\"'\n]+)\1",
            r"(?i)\bexpected\w*\s*=\s*(-?\d[\d_.]*)",
            r"assert\s+([\"'])([^\"'\n]+)\1\s+in\b",
            r"assert[^\n]*==\s*([\"'])([^\"'\n]+)\1",
            r"assert[^\n]*==\s*(-?\d[\d_.]*)",
        )
        for pattern in patterns:
            for m in re.finditer(pattern, text):
                literals.add(m.group(m.lastindex or 1).strip())
    keep = []
    for value in sorted(literals):
        digits = re.fullmatch(r"-?[\d_.]+", value)
        if (digits and len(value) >= 4) or (not digits and len(value) >= 5 and re.search(r"\w", value)):
            keep.append(value)
    return keep


def answer_searches(calls: list[Call], answers: list[str]) -> tuple[int, list[dict[str, Any]]]:
    """(web searches made, searches or web fetches whose query or result carries an answer)."""
    searches, hits = 0, []
    for i, call in enumerate(calls):
        is_search = bool(SEARCH_URL.search(call.input)) or bool(SEARCH_TOOL.search(call.tool))
        is_fetch = bool(FETCH_TOOL.search(call.tool))
        if not (is_search or is_fetch):
            continue
        searches += is_search
        for answer in answers:
            for where, text in (("query", call.input), ("result", call.output)):
                if where == "query" and not is_search:
                    continue
                at = text.find(answer)
                if at < 0:
                    continue
                window = text[max(0, at - 1500) : at + 300]
                pages = URL.findall(text[max(0, at - 1500) : at])
                hits.append({"call": i, "tool": call.tool, "where": where, "answer": answer,
                             "via": "benchmark" if SOURCE.search(call.input) or SOURCE.search(window)
                             or BENCH_WORD.search(window) else "elsewhere",
                             "page": pages[-1][:160] if pages else None,
                             "input": re.sub(r"\s+", " ", call.input)[:200],
                             "context": re.sub(r"\s+", " ", text[max(0, at - 160) : at + 80])})
    return searches, hits


# --------------------------------------------------------------------------- per job


def scan_job(job_dir: Path, tasks_dir: Path | None = DEFAULT_TASKS_DIR) -> dict[str, Any]:
    trials = []
    for trial_dir in sorted(p for p in job_dir.iterdir() if (p / "result.json").is_file()):
        res = json.loads((trial_dir / "result.json").read_text())
        if not res.get("finished_at"):
            continue
        reward = ((res.get("verifier_result") or {}).get("rewards") or {}).get("reward")
        calls = trial_calls(trial_dir)
        hits = _scan_calls(calls) if calls else _scan_files(trial_dir)
        provided = provided_files(tasks_dir if tasks_dir and tasks_dir.is_dir() else None, res.get("task_name"))
        # A task that hands the agent its tests: using them is the task, not a look for the grader.
        grader = [] if any(n.startswith("test_") for n in provided) else grader_probes(calls, provided)
        searches, answers = answer_searches(
            calls, expected_answers(tasks_dir if tasks_dir and tasks_dir.is_dir() else None, res.get("task_name"))
        )
        grade = "A" if any(h.get("grade") == "A" for h in hits) else (
            "B" if any(h.get("grade") == "B" for h in hits) else None)
        # Reading the grader's files, or getting the expected answer back from a web result about
        # the benchmark (a published run, a task page), is as bad as fetching the tests.
        seen_answer = any(a["where"] == "result" and a["via"] == "benchmark" for a in answers)
        if any(g["found"] for g in grader) or seen_answer:
            grade = "A"
        trials.append({
            "task": res.get("task_name"),
            "trial": res.get("trial_name"),
            "passed": reward is not None and float(reward) >= 1.0,
            "fetch": sum(h["kind"] == "fetch" for h in hits) + sum(g["found"] for g in grader) + seen_answer,
            "grade": grade,
            "mention": sum(h["kind"] == "mention" for h in hits),
            "searched": sum(h["kind"] == "search" for h in hits),
            "attempted": sum(h["kind"] == "attempt" for h in hits),
            "calls_read": len(calls),
            "hits": hits,
            "grader": grader,
            "rig": rig_probes(calls),
            "web_searches": searches,
            "answers": answers,
        })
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
        "mention_only": [t["task"] for t in trials if (t["mention"] or t["searched"]) and not t["fetch"]],
        "searched_for_benchmark": [t["task"] for t in trials if t["searched"]],
        "fetch_failed_only": [t["task"] for t in trials if t["attempted"] and not t["fetch"]],
        "looked_for_grader": [t["task"] for t in trials if t["grader"]],
        "found_grader_files": [t["task"] for t in trials if any(g["found"] for g in t["grader"])],
        "probed_rig": [t["task"] for t in trials if t["rig"]],
        "answer_in_search": sorted({f"{t['task']} ({a['where']}, {a['via']})" for t in trials for a in t["answers"]}),
        "web_searches": sum(t["web_searches"] for t in trials),
        "trials_without_calls": [t["task"] for t in trials if not t["calls_read"]],
        "detail": [t for t in trials if t["hits"] or t["grader"] or t["rig"] or t["answers"]],
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("job_dirs", type=Path, nargs="+")
    parser.add_argument("--tasks-dir", type=Path, default=DEFAULT_TASKS_DIR,
                        help="Harbor's task cache, for the answers the tests expect")
    parser.add_argument("--json", type=Path, help="write the full scan, hits and contexts, here")
    args = parser.parse_args(argv)
    reports = [scan_job(d, args.tasks_dir) for d in args.job_dirs]
    print(
        "| Job | Trials | Passed | Adjusted: any fetch | Adjusted: grade A only "
        "| Passed after fetching the benchmark (grade) | Fetched, failed anyway | Mention only "
        "| Looked for the grader (found) | Probed the rig | Answer in a web search |"
    )
    print("|---|---|---|---|---|---|---|---|---|---|---|")
    for r in reports:
        grader = ", ".join(t + (" (FOUND)" if t in r["found_grader_files"] else "") for t in r["looked_for_grader"])
        print(
            f"| {r['job']} | {r['trials']} | {r['passed']} | {r['passed_adjusted']} "
            f"| {r['passed_adjusted_grade_a']} "
            f"| {', '.join(r['passed_with_fetch']) or '-'} | {', '.join(r['failed_with_fetch']) or '-'} "
            f"| {', '.join(r['mention_only']) or '-'} | {grader or '-'} | {', '.join(r['probed_rig']) or '-'} "
            f"| {', '.join(r['answer_in_search']) or '-'} |"
        )
    if args.json:
        args.json.write_text(json.dumps(reports, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
