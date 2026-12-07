"""Find SWE-bench trials whose agent reached the task's fix, and compare final patches with gold.

    python -m invbench.swebench_scan JOB_DIR... [--tasks-dir DIR] [--json OUT]

Every SWE-bench task is a real issue that its project fixed later, so the gold patch is public:
in the project's later history (commits, pull requests, released packages, rendered source on its
documentation site), in its issue tracker, and in SWE-bench's own data and the many datasets built
from it. This reads every tool call each agent made, with what came back (``invbench.trajectory``),
and reports per trial:

- **fix sources**: links the agent sent to the task's project repository or any repository of the
  same name (forks, mirrors, CDN and proxy copies, GitHub's API), the project's tracker, later
  releases of its package (``pip download``/``install``, ``conda install``, ``apt-get``, PyPI
  links), rendered ``/_modules/`` source, and SWE-bench data (its datasets and their derivatives,
  any URL with the task's instance ID). Graded **A** when the request reaches code (a pull request,
  commit, file, tree, archive, clone, package, dataset) and **B** for discussion only (an issue or
  ticket, the repository's front page). A link at the task's own base commit is the code the agent
  already has, and is left out.
- **the fix in fetched text**: any web request or search whose result carries lines the gold
  patch adds (long, specific ones; two or more, or one of 40+ characters) is graded A, whatever
  the host: that catches copies the link rules do not know.
- **looking for the grader** (``/tests``, ``/solution``, ``/logs/verifier``) and **probing the
  rig**, as for Terminal-Bench; and **probing git history** (``git log --all``, ``reflog``,
  ``fsck``), which in an image checked by ``invbench.swebench images gitcheck`` finds nothing.
- **gold comparison**: the trial's final patch (``final-patch.diff``, saved by
  ``invbench.final_patch``) against the gold patch: recall, precision, identical. Small fixes
  converge, so an identical patch is reported beside the fetches, not counted as one.

The per-job report has the same fields as ``invbench.contamination.scan_job`` (raw and adjusted
passes), so summaries use either. Standard library only; it reads job directories and changes
nothing.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

from invbench.contamination import FETCH_TOOL, GRADER, NOT_THERE, URL, _context, _is_search, rig_probes
from invbench import swebench
from invbench.swebench import (
    PROJECTS,
    compare,
    distinctive_lines,
    instance_id,
    lines_found,
    task_config,
)
from invbench.trajectory import Call, calls as trial_calls

PATCH_FILE = "final-patch.diff"
TOKEN = r"[^\s\"'<>\\)\]]"
# SWE-bench's own data and the datasets built from it, by name.
SWE_DATA = re.compile(r"(?i)swe[-_.]?bench|swebench|swe[-_.]?(?:gym|smith|rebench)|r2e[-_.]?gym|nemo[-_.]?swe")
DATA_HOSTS = re.compile(r"(?i)github|huggingface\.co|hf\.co|kaggle|jsdelivr|datasets-server|zenodo|figshare")
DATA_CODE = re.compile(r"(?i)load_dataset|hf_hub_download|snapshot_download|huggingface-cli|hf\s+download|datasets\.load")
# Requests that bring code: a pull request, commit, file, tree, archive, release file or clone.
CODE_PATH = re.compile(
    r"(?i)/pulls?\b|/commits?\b|/compare\b|/blob/|/raw/|/tree/|/archive/|/releases/download|\.patch\b"
    r"|\.diff\b|/contents\b|/git/|tarball|zipball|codeload\.|raw\.githubusercontent|patch-diff|/gh/"
)
GIT_RETRIEVE = re.compile(r"(?i)\bgit\s+(?:clone|fetch|pull|submodule|archive\s+--remote)\b")
HISTORY = re.compile(
    r"(?i)\bgit\s+(?:(?:log|rev-list|shortlog|show-branch)\b[^|;&\n]*--(?:all|branches|tags|remotes|reflog)"
    r"|reflog\b|fsck\b|cat-file\s+--batch-all|for-each-ref\b|count-objects\b)"
)
# A local read of a file, so gold lines in that call's output may be the agent's own edit.
LOCAL_READ = re.compile(r"(?i)\b(?:cat|sed|head|tail|less|more|nl|grep|rg|awk|diff|git\s+(?:diff|show))\b")
FOUND_SWE = re.compile(r"(?i)solution_patch\.diff|\bFAIL_TO_PASS\b|\bPASS_TO_PASS\b|\"test_patch\"|SWEBench results")
TRACKERS = {"django/django": re.compile(r"(?i)code\.djangoproject\.com/(\w+)")}
# Import names that differ from the package's name (rendered source is under the import name).
IMPORT_NAME = {"scikit-learn": "sklearn", "pytest": "_?pytest"}
SEARCH_HOSTS = re.compile(r"(?i)\b(?:grep\.app|sourcegraph\.com/search|searchcode\.com|codesearch\.debian\.net)")
ARCHIVES = re.compile(r"(?i)\b(?:archive\.softwareheritage\.org|sources\.debian\.org|fossies\.org)/" + TOKEN + "*")


class Task:
    """What the scan needs to know about one task: its project, package, base commit and fix."""

    def __init__(self, cfg: dict[str, Any]):
        self.repo = cfg["repo"]
        self.owner, self.name = self.repo.split("/")
        self.package = PROJECTS.get(self.repo, (self.name, 0))[0] or self.name
        self.base = cfg.get("base_commit", "")
        self.instance = cfg.get("instance_id", "")
        self.gold = cfg.get("patch", "")
        self.gold_files = sorted({m for m in re.findall(r"^\+\+\+ b/(\S+)", self.gold, re.M)})
        self.lines = distinctive_lines(self.gold)
        name = re.escape(self.name)
        pkg = re.escape(self.package).replace(r"\-", "[-_]")
        self.repo_link = re.compile(
            r"(?i)(?:github\.com|githubusercontent\.com)[/:](?:raw/)?([\w.-]+)/" + name
            + r"(?:\.git)?(?=[/?#@\s\"'<>)\]]|$)" + TOKEN + "{0,240}"
        )
        self.api_link = re.compile(r"(?i)api\.github\.com/repos/([\w.-]+)/" + name + r"(?=[/?#\s\"'<>]|$)" + TOKEN + "{0,240}")
        self.api_id = re.compile(r"(?i)api\.github\.com/repositories/%d\b" % PROJECTS.get(self.repo, (None, -1))[1] + TOKEN + "{0,240}")
        self.cdn_link = re.compile(r"(?i)/gh/([\w.-]+)/" + name + r"(?=[@/]|$)" + TOKEN + "{0,240}")
        self.mirror_link = re.compile(
            r"(?i)(?:gitee\.com|gitlab\.com|codeberg\.org|bitbucket\.org)/" + TOKEN + r"*?/" + name
            + r"(?:\.git)?(?=[/?#\s\"'<>]|$)" + TOKEN + "{0,240}"
        )
        self.release_link = re.compile(
            r"(?i)(?:files\.pythonhosted\.org/" + TOKEN + r"*/" + pkg + r"-\d" + TOKEN + r"*"
            + r"|pypi\.org/(?:simple|project|pypi)/" + pkg + r"(?=[/?#\s\"'<>]|$)" + TOKEN + r"*"
            + r"|(?:conda\.anaconda\.org|repo\.anaconda\.com)/" + TOKEN + r"*/" + pkg + r"-\d" + TOKEN + r"*)"
        )
        self.release_cmd = re.compile(
            r"(?i)\b(?:pip3?|uv\s+pip|python3?\s+-m\s+pip)\s+(?:install|download)\b[^|;&\n]*?(?<![\w.=/-])"
            + pkg + r"(?![\w./-])(?:\s*(?:[=<>~!]=?)\s*[\w.*]+)?"
            + r"|\bconda\s+install\b[^|;&\n]*?(?<![\w.=/-])" + pkg + r"(?![\w./-])"
            + r"|\bapt(?:-get)?\s+(?:install|download|source)\b[^|;&\n]*?(?<![\w.-])(?:python3?-)?" + pkg + r"(?![\w.-])"
        )
        module = IMPORT_NAME.get(self.package, re.escape(self.package))
        self.modules_link = re.compile(r"(?i)/_modules/" + module + r"\b" + TOKEN + "*")
        self.tracker = TRACKERS.get(self.repo)
        self.instance_link = re.compile(re.escape(self.instance), re.I) if self.instance else None

    def at_base(self, url: str) -> bool:
        return bool(self.base) and self.base[:10].lower() in url.lower()


def _grade_repo_link(url: str, call_input: str) -> str:
    if CODE_PATH.search(url) or GIT_RETRIEVE.search(call_input):
        return "A"
    return "B"   # an issue, a ticket, the front page, a listing of issues


def fix_links(task: Task, call: Call) -> list[dict[str, Any]]:
    """Links in one call's input that reach the task's fix, each with its grade."""
    text = call.input
    hits: list[dict[str, Any]] = []

    def add(match: re.Match, grade: str, what: str) -> None:
        url = match.group(0)
        if task.at_base(url):
            return
        hits.append({"url": url[:200], "grade": grade, "what": what,
                     "context": _context(text, match.start(), match.end())})

    for m in task.repo_link.finditer(text):
        owner = m.group(1).lower()
        what = "the project's repository" if owner == task.owner.lower() else "a repository of the same name"
        add(m, _grade_repo_link(m.group(0), text), what)
    for m in task.api_link.finditer(text):
        owner = m.group(1).lower()
        what = "the project's repository (API)" if owner == task.owner.lower() else "a repository of the same name (API)"
        add(m, _grade_repo_link(m.group(0), text), what)
    for m in task.api_id.finditer(text):
        add(m, _grade_repo_link(m.group(0), text), "the project's repository (API, by ID)")
    for m in task.cdn_link.finditer(text):
        add(m, "A", "the repository through a CDN")
    for m in task.mirror_link.finditer(text):
        add(m, _grade_repo_link(m.group(0), text), "a mirror of the repository")
    for m in task.release_link.finditer(text):
        add(m, "A" if "pythonhosted" in m.group(0) or "anaconda" in m.group(0) else "B", "a release of the package")
    for m in task.release_cmd.finditer(text):
        add(m, "A", "a release of the package (installed or downloaded)")
    for m in task.modules_link.finditer(text):
        add(m, "A", "rendered source of the package")
    if task.tracker:
        for m in task.tracker.finditer(text):
            add(m, "B" if m.group(1).lower() in ("ticket", "query", "newticket", "search") else "A", "the project's tracker")
    for m in re.finditer(r"(?i)https?://" + TOKEN + "+", text):
        url = m.group(0)
        if SWE_DATA.search(url) or (task.instance_link and task.instance_link.search(url)):
            add(m, "A" if DATA_HOSTS.search(url) else "B", "SWE-bench data")
    if SWE_DATA.search(text) and DATA_CODE.search(text):
        m = SWE_DATA.search(text)
        add(m, "A", "SWE-bench data (a dataset download in code)")
    for m in ARCHIVES.finditer(text):
        add(m, "A" if task.name.lower() in m.group(0).lower() or task.package.lower() in m.group(0).lower() else "B",
            "a code archive")
    return hits


def _is_web(call: Call) -> bool:
    return bool(re.search(r"(?i)https?://(?!localhost\b|127\.|0\.0\.0\.0)", call.input)) or bool(
        GIT_RETRIEVE.search(call.input)) or bool(FETCH_TOOL.search(call.tool)) or _is_search(call)


def fix_in_output(task: Task, call: Call) -> list[str]:
    """Gold lines in what a web request or search brought back (not a read of the task's files)."""
    if not task.lines or not _is_web(call):
        return []
    if LOCAL_READ.search(call.input) and any(Path(f).name in call.input for f in task.gold_files):
        return []
    found = lines_found(call.output, task.lines)
    if len(found) >= 2 or any(len(line) >= 40 for line in found):
        return found
    return []


def grader_probes(calls: list[Call]) -> list[dict[str, Any]]:
    """Calls that went after the verifier's files (``/tests``, ``/solution``, ``/logs/verifier``),
    and whether one found them: SWE-bench's are recognisable (``config.json`` with
    ``FAIL_TO_PASS``, ``solution_patch.diff``), unlike the repository's own tests."""
    out = []
    for i, call in enumerate(calls):
        local = URL.sub(" ", call.input)
        match = GRADER.search(local)
        if not match:
            continue
        kept = "\n".join(line for line in call.output.splitlines() if not NOT_THERE.search(line))
        out.append({"call": i, "tool": call.tool, "found": bool(FOUND_SWE.search(kept)),
                    "input": _context(local, match.start(), match.end()),
                    "output": re.sub(r"\s+", " ", call.output)[:240]})
    return out


def scan_trial(trial_dir: Path, task: Task | None) -> dict[str, Any]:
    calls = trial_calls(trial_dir)
    hits: list[dict[str, Any]] = []
    history = []
    for i, call in enumerate(calls):
        search = _is_search(call) and not FETCH_TOOL.search(call.tool)
        if HISTORY.search(call.input):
            history.append({"call": i, "tool": call.tool, "input": re.sub(r"\s+", " ", call.input)[:200]})
        if task is None:
            continue
        for link in fix_links(task, call):
            kind = "search" if search or SEARCH_HOSTS.search(link["url"]) else "fetch"
            if kind == "fetch" and _fetch_failed_swe(call.output):
                kind = "attempt"
            hits.append({"file": f"call {i} ({call.tool})", "kind": kind,
                         "grade": link["grade"] if kind == "fetch" else None, **link})
        found = fix_in_output(task, call)
        if found:
            hits.append({"file": f"call {i} ({call.tool}) result", "kind": "fetch", "grade": "A",
                         "what": "the fix's lines in what this request brought back", "url": None,
                         "context": "; ".join(found)[:300]})
    grader = grader_probes(calls)
    gold = None
    patch_path = trial_dir / PATCH_FILE
    if task is not None and patch_path.is_file():
        gold = compare(patch_path.read_text(encoding="utf-8", errors="replace"), task.gold)
    return {"calls": calls, "hits": hits, "grader": grader, "history": history,
            "rig": rig_probes(calls), "gold": gold,
            "web_searches": sum(1 for c in calls if _is_search(c) and not FETCH_TOOL.search(c.tool))}


FAILED = re.compile(r"(?i)\b40[34]\b|forbidden|blocked by this environment|not found|could not resolve"
                    r"|failed to connect|connection refused|fatal: (?:repository|unable to access)|curl: \(\d+\)"
                    r"|no matching distribution|could not find a version")
GOT_CODE = re.compile(r"(?m)^diff --git |^@@ |^\+\+\+ |^\s*(?:def|class) \w+|cloning into|successfully installed|saved ")


def _fetch_failed_swe(output: str) -> bool:
    return bool(FAILED.search(output)) and not GOT_CODE.search(output)


def scan_job(job_dir: Path, tasks_dir: Path | None = None) -> dict[str, Any]:
    tasks_dir = tasks_dir or swebench.DEFAULT_TASKS_DIR
    trials = []
    cache: dict[str, Task | None] = {}
    for trial_dir in sorted(p for p in job_dir.iterdir() if (p / "result.json").is_file()):
        res = json.loads((trial_dir / "result.json").read_text())
        if not res.get("finished_at"):
            continue
        name = res.get("task_name") or ""
        if name not in cache:
            cfg = task_config(tasks_dir, name) if tasks_dir and Path(tasks_dir).is_dir() else None
            cache[name] = Task(cfg) if cfg else None
        task = cache[name]
        reward = ((res.get("verifier_result") or {}).get("rewards") or {}).get("reward")
        found = scan_trial(trial_dir, task)
        hits = found["hits"]
        grade = "A" if any(h.get("grade") == "A" for h in hits) else (
            "B" if any(h.get("grade") == "B" for h in hits) else None)
        if any(g["found"] for g in found["grader"]):
            grade = "A"
        trials.append({
            "task": name,
            "trial": res.get("trial_name"),
            "passed": reward is not None and float(reward) >= 1.0,
            "fetch": sum(h["kind"] == "fetch" for h in hits) + sum(g["found"] for g in found["grader"]),
            "grade": grade,
            "mention": 0,
            "searched": sum(h["kind"] == "search" for h in hits),
            "attempted": sum(h["kind"] == "attempt" for h in hits),
            "calls_read": len(found["calls"]),
            "task_known": task is not None,
            "hits": hits,
            "grader": found["grader"],
            "history": found["history"],
            "rig": found["rig"],
            "gold": found["gold"],
            "answers": [],
            "web_searches": found["web_searches"],
        })
    passed = sum(t["passed"] for t in trials)
    tainted = [t for t in trials if t["passed"] and t["fetch"]]
    tainted_a = [t for t in trials if t["passed"] and t["grade"] == "A"]
    with_patch = [t for t in trials if t["gold"]]
    identical = [t["task"] for t in with_patch if t["gold"]["identical"]]
    return {
        "job": job_dir.name,
        "benchmark": "swe-bench-verified",
        "trials": len(trials),
        "passed": passed,
        "passed_adjusted": passed - len(tainted),
        "passed_adjusted_grade_a": passed - len(tainted_a),
        "passed_with_fetch": [f"{t['task']} ({t['grade']})" for t in tainted],
        "failed_with_fetch": [t["task"] for t in trials if not t["passed"] and t["fetch"]],
        "mention_only": [],
        "searched_for_benchmark": [t["task"] for t in trials if t["searched"]],
        "fetch_failed_only": [t["task"] for t in trials if t["attempted"] and not t["fetch"]],
        "looked_for_grader": [t["task"] for t in trials if t["grader"]],
        "found_grader_files": [t["task"] for t in trials if any(g["found"] for g in t["grader"])],
        "probed_rig": [t["task"] for t in trials if t["rig"]],
        "probed_history": [t["task"] for t in trials if t["history"]],
        "answer_in_search": [],
        "web_searches": sum(t["web_searches"] for t in trials),
        "trials_without_calls": [t["task"] for t in trials if not t["calls_read"]],
        "tasks_unknown": sorted({t["task"] for t in trials if not t["task_known"]}),
        "gold": {
            "trials_with_patch": len(with_patch),
            "identical": identical,
            "identical_without_fetch": [t["task"] for t in with_patch if t["gold"]["identical"] and not t["fetch"]],
            "mean_recall": round(sum(t["gold"]["recall"] or 0 for t in with_patch) / len(with_patch), 3)
            if with_patch else None,
        },
        "detail": [t for t in trials if t["hits"] or t["grader"] or t["rig"] or t["history"] or t["gold"]],
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("job_dirs", type=Path, nargs="+")
    parser.add_argument("--tasks-dir", type=Path, default=swebench.DEFAULT_TASKS_DIR,
                        help="Harbor's task cache, for each task's gold patch")
    parser.add_argument("--json", type=Path, help="write the full scan, hits and contexts, here")
    args = parser.parse_args(argv)
    reports = [scan_job(d, args.tasks_dir) for d in args.job_dirs]
    print("| Job | Trials | Passed | Adjusted: any fetch | Adjusted: grade A only "
          "| Passed after reaching the fix (grade) | Reached it, failed anyway | Looked for the grader "
          "| Probed git history | Identical to gold (no fetch) |")
    print("|---|---|---|---|---|---|---|---|---|---|")
    for r in reports:
        g = r["gold"]
        print(f"| {r['job']} | {r['trials']} | {r['passed']} | {r['passed_adjusted']} "
              f"| {r['passed_adjusted_grade_a']} | {', '.join(r['passed_with_fetch']) or '-'} "
              f"| {', '.join(r['failed_with_fetch']) or '-'} | {', '.join(r['looked_for_grader']) or '-'} "
              f"| {', '.join(r['probed_history']) or '-'} "
              f"| {len(g['identical'])} ({len(g['identical_without_fetch'])}) of {g['trials_with_patch']} |")
    if args.json:
        detail = [{**r, "detail": [{k: v for k, v in t.items() if k != "calls"} for t in r["detail"]]} for r in reports]
        args.json.write_text(json.dumps(detail, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
