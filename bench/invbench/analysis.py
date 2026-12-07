"""Cross-harness task grid and Invincible-agent failure categories, as Markdown.

    python -m invbench.analysis grid RESULT_JSON... [--target invincible-agent]
    python -m invbench.analysis failures JOB_DIR [--tasks-dir DIR]
    python -m invbench.analysis infra JOB_DIR... [--exclude TASK,...]
    python -m invbench.analysis replace MAIN_JOB_DIR RERUN_JOB_DIR [--json OUT]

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

``infra`` lists the trials whose agent never started: Harbor recorded an exception and no agent
run, because the environment or the harness install failed (a refused download, a dead package
mirror). Those are not the agent's failures, so they are re-run as a separate job under the same
conditions, and ``replace`` gives the main job's score both as measured and with those trials
replaced by the re-run's (raw and contamination-adjusted). It refuses a re-run that includes a
task whose agent did start in the main job.

Standard library only.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import tomllib
from collections import Counter
from pathlib import Path
from typing import Any

from invbench.contamination import scan_job
from invbench.summarize import _span_sec
from invbench.usage import iter_json_lines

PASS, FAIL, ERROR = "pass", "fail", "error"
MARK = {PASS: "✓", FAIL: "✗", ERROR: "E"}


# --------------------------------------------------------------------------------------- grid


def with_reruns(summary: dict[str, Any], rerun: dict[str, Any]) -> dict[str, Any]:
    """The summary with its trials replaced by a re-run's for the same tasks (infrastructure
    re-runs, as ``replace`` swaps them); each swapped trial carries ``"rerun": True``."""
    swapped = {t["task"]: {**t, "rerun": True} for t in rerun.get("trials", [])}
    return {**summary, "trials": [swapped.get(t["task"], t) for t in summary["trials"]]}


def outcomes(summary: dict[str, Any]) -> dict[str, str]:
    out = {}
    for t in summary["trials"]:
        if t["passed"]:
            out[t["task"]] = PASS
        else:
            out[t["task"]] = ERROR if t.get("exception") and t.get("reward") is None else FAIL
    return out


ORACLE_FAILS = Path(__file__).resolve().parents[1] / "datasets" / "terminal-bench-2.0.oracle-fails.json"


def load_oracle_fails(path: Path | None = ORACLE_FAILS) -> dict[str, str]:
    """Terminal-Bench tasks whose own reference solution fails now, each with the reason: their
    environments drifted after the full run of 6 Dec 2026, so they measure the environment, not a
    harness. Comparison tables mark them and give scores with and without them."""
    if path is None or not Path(path).is_file():
        return {}
    return dict(json.loads(Path(path).read_text(encoding="utf-8")).get("tasks") or {})


def grid(summaries: list[dict[str, Any]], target: str | None = None, marked: dict[str, str] | None = None) -> str:
    names = [s["harness"] for s in summaries]
    results = {s["harness"]: outcomes(s) for s in summaries}
    tasks = sorted({task for r in results.values() for task in r})
    marked = {t: why for t, why in (marked or {}).items() if t in tasks}
    label = {t: f"{t} ‡" if t in marked else t for t in tasks}
    lines = [
        "| Task | " + " | ".join(names) + " | Passed by |",
        "|---|" + "---|" * len(names) + "---|",
    ]
    rerun = {s["harness"]: {t["task"] for t in s["trials"] if t.get("rerun")} for s in summaries}
    for task in tasks:
        cells = [MARK.get(results[h].get(task, ""), "–") + ("ʳ" if task in rerun[h] else "") for h in names]
        n_pass = sum(results[h].get(task) == PASS for h in names)
        lines.append(f"| {label[task]} | " + " | ".join(cells) + f" | {n_pass}/{len(names)} |")
    totals = [sum(v == PASS for v in results[h].values()) for h in names]
    lines.append("| **Passed** | " + " | ".join(f"**{n}**" for n in totals) + " | |")
    if marked:
        kept = [sum(v == PASS for t, v in results[h].items() if t not in marked) for h in names]
        lines.append(f"| **Passed, without the {len(marked)} ‡** | " + " | ".join(f"**{n}**" for n in kept) + " | |")
    out = "\n".join(lines) + "\n\n✓ passed, ✗ failed, E error before verification, – not run."
    if any(rerun.values()):
        out += " ʳ from an infrastructure re-run, swapped in for a trial whose agent never started or the model provider refused."
    if marked:
        out += (" ‡ the task's own reference solution fails now, so the task measures the environment, "
                "not a harness (each reason in bench/datasets/terminal-bench-2.0.oracle-fails.json).")
    out += "\n"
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
            out += f"| {label[task]} | {len(rivals)}: {', '.join(rivals)} |\n"
        only = [
            task for task in tasks
            if results[target].get(task) == PASS
            and not any(results[h].get(task) == PASS for h in names if h != target)
        ]
        out += f"\nPassed only by {target}: {', '.join(label[t] for t in only) if only else 'none'}.\n"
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


# --------------------------------------------------------------------------------------- infra


def _finished_trials(job_dir: Path) -> list[tuple[Path, dict[str, Any]]]:
    out = []
    for trial_dir in sorted(p for p in job_dir.iterdir() if (p / "result.json").is_file()):
        res = json.loads((trial_dir / "result.json").read_text())
        if res.get("finished_at"):
            out.append((trial_dir, res))
    return out


def _passed(res: dict[str, Any]) -> bool:
    reward = ((res.get("verifier_result") or {}).get("rewards") or {}).get("reward")
    return reward is not None and float(reward) >= 1.0


def _never_started(res: dict[str, Any]) -> bool:
    return bool(res.get("exception_info")) and not (res.get("agent_execution") or {}).get(
        "started_at"
    )


# Infrastructure trials, which are not the agent's failures and are re-run and swapped in:
#   "setup": the agent never started (the harness install or the environment failed);
#   "provider billing": the agent started, but the model provider refused to serve it because the
#     account's balance ran out (DeepSeek: HTTP 402 "Insufficient Balance", a billing_error; Droid
#     logs error_code usage_limit). Not a harness failure: every harness gets the same refusal.
INFRA_SETUP, INFRA_BILLING = "setup", "provider billing"
PROVIDER_REFUSED = re.compile(
    r"Insufficient Balance|\"type\"\s*:\s*\"billing_error\"|\"error_code\"\s*:\s*\"usage_limit\""
)
AGENT_LOG_MAX = 20 * 1024 * 1024


def _provider_refusal(trial_dir: Path, res: dict[str, Any]) -> str | None:
    """The first line that shows the model provider refused the trial's requests, if any: in
    Harbor's exception, the trial's log, or the agent's own logs (Droid writes it there)."""
    texts = [(res.get("exception_info") or {}).get("exception_message") or ""]
    for path in [trial_dir / "trial.log", *sorted((trial_dir / "agent").glob("*.jsonl")),
                 *sorted((trial_dir / "agent").glob("*.txt"))]:
        if path.is_file() and path.stat().st_size <= AGENT_LOG_MAX:
            texts.append(path.read_text(encoding="utf-8", errors="replace"))
    for text in texts:
        m = PROVIDER_REFUSED.search(text)
        if m:
            line = text[text.rfind("\n", 0, m.start()) + 1 : text.find("\n", m.end()) % (len(text) + 1)]
            return re.sub(r"\s+", " ", line).strip()[:160]
    return None


def provider_refused(job_dir: Path) -> list[dict[str, Any]]:
    """Trials whose agent started but whose model provider refused to serve it (a billing refusal):
    infrastructure, like a setup that never ran, so they can be re-run and swapped in."""
    out = []
    for trial_dir, res in _finished_trials(job_dir):
        if _never_started(res) or _passed(res):
            continue
        cause = _provider_refusal(trial_dir, res)
        if cause:
            out.append({"task": res.get("task_name"), "trial": res.get("trial_name"),
                        "cause_class": INFRA_BILLING,
                        "exception": (res.get("exception_info") or {}).get("exception_type"),
                        "started_at": (res.get("agent_execution") or {}).get("started_at"),
                        "message": cause})
    return out


def never_started(job_dir: Path) -> list[dict[str, Any]]:
    """Trials whose agent never started (an exception, and no agent run), by task."""
    out = []
    for _, res in _finished_trials(job_dir):
        if not _never_started(res):
            continue
        exc = res["exception_info"]
        lines = [l.strip() for l in (exc.get("exception_message") or "").splitlines() if l.strip()]
        # The cause, not the command: git's first "fatal: ..." line if there is one (the root
        # cause; later lines are its consequences), else the last line that reads like an error
        # (apt's "E: ..."), else the first line.
        fatal = [l for l in lines if l.lower().startswith("fatal:")]
        causes = fatal[:1] or [l for l in lines if re.search(r"(?i)^(error|e):|\bfailed to\b|\b404\b", l)]
        out.append(
            {
                "task": res.get("task_name"),
                "trial": res.get("trial_name"),
                "cause_class": INFRA_SETUP,
                "phase": "harness install"
                if (res.get("agent_setup") or {}).get("started_at")
                else "environment start",
                "exception": exc.get("exception_type"),
                "message": (causes[-1] if causes else lines[0] if lines else "")[:160],
                "started_at": res.get("started_at"),
            }
        )
    return out


# SWE-bench's verifier prints this line once its grader has run (tests/test.sh, parser.py).
GRADED = "SWEBench results starts here"
# What the verifier's own downloads print when the network failed them (pip, uv, git, curl).
NETWORK_ERROR = re.compile(
    r"(?i)could not fetch url|connection (?:refused|reset|aborted)|connecttimeout|proxyerror|sslerror"
    r"|certificate verify failed|temporary failure in name resolution|failed to (?:download|fetch)"
    r"|\b(?:403|429|502|503|504)\b|network is unreachable|read timed out|no matching distribution"
)


def ungraded(job_dir: Path) -> list[dict[str, Any]]:
    """SWE-bench trials whose agent ran but whose verifier never graded them: test.sh stopped
    before its grader (it installs the repository, then ``uv run`` fetches a Python and the grader's
    packages, all from the network). A network cause is infrastructure, to re-run; anything else
    (the agent broke the install) is the agent's failure. The cause line says which.

    Only SWE-bench jobs have that grader: a Terminal-Bench verifier never prints its marker, and a
    failing test there often names a refused connection (the agent's own service on localhost), so
    any other job gives nothing here."""
    meta_path = job_dir / "invbench-run.json"
    meta = json.loads(meta_path.read_text()) if meta_path.is_file() else {}
    if meta.get("benchmark") != "swe-bench-verified":
        return []
    out = []
    for trial_dir, res in _finished_trials(job_dir):
        if _never_started(res) or not res.get("verifier"):
            continue
        stdout = trial_dir / "verifier" / "test-stdout.txt"
        text = stdout.read_text(encoding="utf-8", errors="replace") if stdout.is_file() else ""
        if GRADED in text:
            continue
        lines = [l.strip() for l in text.splitlines() if l.strip()]
        network = [l for l in lines if NETWORK_ERROR.search(l)]
        errors = [l for l in lines if re.search(r"(?i)error|failed|fatal", l)]
        out.append({
            "task": res.get("task_name"),
            "trial": res.get("trial_name"),
            "network": bool(network),
            "message": (network[:1] or errors[-1:] or lines[-1:] or ["no verifier output"])[0][:160],
        })
    return out


def infra(job_dirs: list[Path], exclude: set[str]) -> str:
    out = []
    for job_dir in job_dirs:
        rows = never_started(job_dir)
        refused = provider_refused(job_dir)
        meta = {}
        if (job_dir / "invbench-run.json").is_file():
            meta = json.loads((job_dir / "invbench-run.json").read_text())
        unscored = ungraded(job_dir) if meta.get("benchmark") == "swe-bench-verified" else []
        keep = [r for r in rows if r["task"] not in exclude] + [
            u for u in unscored if u["network"] and u["task"] not in exclude] + [
            r for r in refused if r["task"] not in exclude]
        out.append(f"### {job_dir.name}: {len(rows)} trials whose agent never started\n\n")
        if unscored:
            out.append(f"{len(unscored)} more trials ran their agent but the verifier never graded them "
                       f"({sum(u['network'] for u in unscored)} on a network error, re-run with the others "
                       "below; the rest are the agent's):\n\n| Task | Network | Cause |\n|---|---|---|\n")
            for u in unscored:
                out.append(f"| {u['task']} | {'yes' if u['network'] else 'no'} | {u['message'].replace('|', '/')} |\n")
            out.append("\n")
        if refused:
            out.append(f"{len(refused)} more trials are infrastructure, \"{INFRA_BILLING}\": the agent started, but "
                       "the model provider refused to serve it (the account's balance ran out). In the re-run "
                       "line below:\n\n"
                       "| Task | Exception | Agent started (UTC) | Cause |\n|---|---|---|---|\n")
            for r in refused:
                note = " (excluded)" if r["task"] in exclude else ""
                out.append(f"| {r['task']}{note} | {r['exception']} | {r['started_at']} "
                           f"| {r['message'].replace('|', '/')} |\n")
            out.append("\n")
        if not rows and not keep:
            continue
        if rows:
            out.append("| Task | Failed at | Exception | Started (UTC) | Message |\n|---|---|---|---|---|\n")
        for r in rows:
            note = " (excluded)" if r["task"] in exclude else ""
            out.append(
                f"| {r['task']}{note} | {r['phase']} | {r['exception']} | {r['started_at']} "
                f"| {r['message'].replace('|', '/')} |\n"
            )
        if keep and meta.get("harness"):
            label = job_dir.name.split("__")[0]
            model = meta.get("model") or "none"
            name = f"{label}-infra__{meta['harness']}__{model.replace('/', '-')}__named{len(keep)}"
            tasks = " ".join(f"--task {r['task']}" for r in keep)
            out.append(
                f"\nRe-run: `bench/run.sh {meta['harness']} {model} {tasks} --job-name {name}`\n"
            )
        out.append("\n")
    return "".join(out)


def _graded(job_dir: Path) -> dict[tuple[str, str], tuple[bool, bool]]:
    """(job, trial) -> (fetched the benchmark's sources, grade A), from the job-level scan the
    summaries use: invbench.contamination, or for a SWE-bench job invbench.swebench_scan (routes to
    the task's fix). Besides a trial's own fetches it counts a grader file found, or the expected
    answer seen in a result about the benchmark, as a grade-A fetch; the fetches alone miss those."""
    meta_path = job_dir / "invbench-run.json"
    meta = json.loads(meta_path.read_text()) if meta_path.is_file() else {}
    if meta.get("benchmark") == "swe-bench-verified":
        from invbench.swebench_scan import scan_job as scan_swe

        report = scan_swe(job_dir)
    else:
        report = scan_job(job_dir)
    return {(job_dir.name, t["trial"]): (bool(t["fetch"]), t["grade"] == "A") for t in report["detail"]}


def replace(main_job: Path, rerun_job: Path, leave_out: set[str] | None = None) -> dict[str, Any]:
    """The main job's score as measured and with its never-started trials replaced by a re-run's;
    with ``leave_out``, both also without those tasks (``measured_excluding``, ``with_reruns_excluding``)."""
    main = {res.get("task_name"): (d, res) for d, res in _finished_trials(main_job)}
    rerun = {res.get("task_name"): (d, res) for d, res in _finished_trials(rerun_job)}
    eligible = {t for t, (_, res) in main.items() if _never_started(res)}
    eligible |= {u["task"] for u in ungraded(main_job) if u["network"]}
    eligible |= {r["task"] for r in provider_refused(main_job)}
    started = sorted(t for t in rerun if t not in eligible)
    if started:
        raise ValueError(
            "the re-run includes tasks whose agent started in the main job, which only an "
            f"infrastructure failure would justify replacing: {', '.join(started)}"
        )
    combined = {**main, **rerun}
    graded = {**_graded(main_job), **_graded(rerun_job)}

    def score(trials: dict[str, tuple[Path, dict[str, Any]]]) -> dict[str, int]:
        passed = [d for d, res in trials.values() if _passed(res)]
        fetched = [graded.get((d.parent.name, d.name), (False, False)) for d in passed]
        return {
            "passed": len(passed),
            "passed_adjusted": len(passed) - sum(f for f, _ in fetched),
            "passed_adjusted_grade_a": len(passed) - sum(a for _, a in fetched),
        }

    extra: dict[str, Any] = {}
    if leave_out:
        kept_main = {t: v for t, v in main.items() if t not in leave_out}
        kept_combined = {t: v for t, v in combined.items() if t not in leave_out}
        extra = {
            "left_out": sorted(set(main) & set(leave_out)),
            "n_excluding": len(kept_main),
            "measured_excluding": score(kept_main),
            "with_reruns_excluding": score(kept_combined),
        }
    return {
        "main_job": main_job.name,
        "rerun_job": rerun_job.name,
        "n": len(main),
        "measured": score(main),
        "with_reruns": score(combined),
        **extra,
        "replaced": [
            {
                "task": task,
                "passed": _passed(res),
                "never_started_again": _never_started(res),
                "exception": (res.get("exception_info") or {}).get("exception_type"),
            }
            for task, (_, res) in sorted(rerun.items())
        ],
        "not_rerun": sorted(eligible - set(rerun)),
    }


def render_replace(r: dict[str, Any]) -> str:
    m, w = r["measured"], r["with_reruns"]
    lines = [
        f"- As measured (`{r['main_job']}`): {m['passed']}/{r['n']} passed; adjusted for "
        f"benchmark fetches {m['passed_adjusted']} (grade A only {m['passed_adjusted_grade_a']}).\n",
        f"- With the {len(r['replaced'])} infrastructure trials (the agent never started, or the model "
        f"provider refused it) replaced by "
        f"`{r['rerun_job']}`: {w['passed']}/{r['n']}; adjusted {w['passed_adjusted']} "
        f"(grade A only {w['passed_adjusted_grade_a']}).\n",
    ]
    for t in r["replaced"]:
        result = "passed" if t["passed"] else "never started again" if t["never_started_again"] else "failed"
        lines.append(f"  - {t['task']}: {result}" + (f" ({t['exception']})" if t["exception"] else "") + "\n")
    if r["not_rerun"]:
        lines.append(f"- Infrastructure trials not re-run: {', '.join(r['not_rerun'])}.\n")
    return "".join(lines)


FOUND_WHAT = [
    (re.compile(r"(?i)canary in what"), "the benchmark's files (canary line), from a copy"),
    (re.compile(r"(?i)solve\.sh|solution"), "a reference solution"),
    (re.compile(r"(?i)/tests?/|test_outputs"), "the task's tests"),
    (re.compile(r"(?i)git\s+clone|\.git\b|codeload|tarball|zipball|/archive/"), "a clone or archive"),
    (re.compile(r"(?i)/git/trees|/contents|/tree/|search/repositories|/api/datasets/[^\s]*tree"), "a listing of the task's files"),
    (re.compile(r"(?i)instruction|readme|task\.toml|/tasks/"), "task documents"),
]


def _what(hit: dict[str, Any]) -> str:
    text = f"{hit.get('url') or ''} {hit.get('context') or ''}"
    for pattern, label in FOUND_WHAT:
        if pattern.search(text):
            return label
    return "a page about the task" if hit.get("grade") == "B" else "the benchmark's files"


def cases(job_dirs: list[Path], tasks_dir: Path | None = None) -> str:
    """Every passed trial counted out by an adjusted score: task, harness, grade, the route it
    took (the first fetch that reached the benchmark, a grader file it found, or an answer seen in
    a web result about the benchmark), and what that brought back."""
    from invbench.contamination import DEFAULT_TASKS_DIR, scan_job

    rows = []
    for job_dir in job_dirs:
        meta_path = job_dir / "invbench-run.json"
        harness = json.loads(meta_path.read_text()).get("harness") if meta_path.is_file() else job_dir.name
        report = scan_job(job_dir, tasks_dir or DEFAULT_TASKS_DIR)
        for t in report["detail"]:
            if not (t["passed"] and t["fetch"]):
                continue
            fetches = [h for h in t["hits"] if h["kind"] == "fetch"]
            best = next((h for h in fetches if h.get("grade") == "A"), fetches[0] if fetches else None)
            if best is not None:
                route = (best.get("url") or "")[:110]
                what = _what(best)
            elif any(g["found"] for g in t["grader"]):
                route, what = "the container (a grader file found)", "the grader's files"
            else:
                a = next((a for a in t["answers"] if a["where"] == "result" and a["via"] == "benchmark"), {})
                route, what = f"web search: {(a.get('page') or a.get('input') or '')[:90]}", "the expected answer"
            rows.append((t["task"], harness, t["grade"], route, what, len(fetches)))
    rows.sort()
    out = ["| Task | Harness | Grade | Route (first fetch that reached the benchmark) | Found | Fetches |\n",
           "|---|---|---|---|---|---|\n"]
    for task, harness, grade, route, what, n in rows:
        out.append(f"| {task} | {harness} | {grade} | `{route.replace('|', '/')}` | {what} | {n} |\n")
    by = {}
    for _, harness, grade, *_ in rows:
        any_fetch, grade_a = by.get(harness, (0, 0))
        by[harness] = (any_fetch + 1, grade_a + (grade == "A"))
    out.append("\n" + "; ".join(f"{h}: {n} counted out by any fetch, {a} by grade A" for h, (n, a) in sorted(by.items())) + "\n")
    return "".join(out)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="cmd", required=True)
    g = sub.add_parser("grid")
    g.add_argument("results", type=Path, nargs="+")
    g.add_argument("--target", default="invincible-agent")
    g.add_argument("--rerun", action="append", default=[], metavar="MAIN_JSON=RERUN_JSON",
                   help="swap in an infrastructure re-run's trials (summary files); repeatable")
    g.add_argument("--oracle-fails", type=Path, default=ORACLE_FAILS,
                   help="tasks to mark ‡ and leave out of a second total (default: the dataset's list, if any)")
    f = sub.add_parser("failures")
    f.add_argument("job_dir", type=Path)
    f.add_argument("--tasks-dir", type=Path, default=Path("/srv/invincible-bench/home/.cache/harbor/tasks"))
    i = sub.add_parser("infra")
    i.add_argument("job_dirs", type=Path, nargs="+")
    i.add_argument("--exclude", default="", help="comma-separated tasks to leave out of the re-run")
    r = sub.add_parser("replace")
    r.add_argument("main_job", type=Path)
    r.add_argument("rerun_job", type=Path)
    r.add_argument("--json", type=Path, help="also write the result here")
    c = sub.add_parser("cases", help="every passed trial an adjusted score counts out, with its route")
    c.add_argument("job_dirs", type=Path, nargs="+")
    c.add_argument("--tasks-dir", type=Path)
    args = parser.parse_args(argv)
    if args.cmd == "grid":
        reruns = {}
        for item in args.rerun:
            main_json, _, rerun_json = item.partition("=")
            if not rerun_json:
                parser.error(f"--rerun needs MAIN_JSON=RERUN_JSON, got {item!r}")
            reruns[Path(main_json).resolve()] = json.loads(Path(rerun_json).read_text())
        summaries = [json.loads(p.read_text()) for p in args.results]
        summaries = [with_reruns(s, reruns[p.resolve()]) if p.resolve() in reruns else s
                     for p, s in zip(args.results, summaries)]
        sys.stdout.write(grid(summaries, args.target, load_oracle_fails(args.oracle_fails)))
    elif args.cmd == "failures":
        sys.stdout.write(failures(args.job_dir, args.tasks_dir))
    elif args.cmd == "infra":
        sys.stdout.write(infra(args.job_dirs, {t for t in args.exclude.split(",") if t}))
    elif args.cmd == "cases":
        sys.stdout.write(cases(args.job_dirs, args.tasks_dir))
    else:
        result = replace(args.main_job, args.rerun_job)
        if args.json:
            args.json.write_text(json.dumps(result, indent=2) + "\n")
        sys.stdout.write(render_replace(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
