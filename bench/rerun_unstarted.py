#!/usr/bin/env python3
"""Run again exactly the trials of a TB2 job whose agent never started, as a part of that run.

    python3 -I bench/rerun_unstarted.py <job folder> --rig <rig checkout> --splits <bench/splits/tb2-2.0.json>
        [--task NAME ...] [--label-suffix rerun] [--retries 2] [--extra-overlay FILE ...] [--cap USD] [--json] [--run]

The head-to-head report leaves a run incomplete while one of its trials never started: an exception, and no
agent_execution start, because its container or agent setup failed (bench/h2h_report.py). This builds the part that
completes the run.

**What it re-runs:**
- the trials of the splits file's development tasks whose agent never started;
- any task named with --task. Trials of other tasks are never opened.

**How it re-runs them,** as the job ran:
- **The rig:** the same commit. --rig must be a clean checkout of the job's own rig commit. A job whose rig was dirty
  can't be run again exactly, and is refused.
- **The agent:** the same harness and model. Invincible-agent is built from the job's own agent commit (--agent-ref).
  Other harnesses take their version from that rig's versions.env, so the version comes back the same.
- **The settings:** the same rig settings, as its run record has them (blocked, install cache, headless, peak hold).
- **The overlays:** the launcher's own, from its record, mapped to this checkout when they are the rig's files. The
  overlays that rig's bench/run.sh adds itself (the block overlay, meter.yaml, and its TB2 overlays once it has them) are
  left to it.
- **The route:** a metered job goes through bench/meter.sh run again, with --cap. Any other job goes through bench/run.sh.
- **More overlays:** --extra-overlay adds overlays, such as the mirror overlay every new run has
  (compose/debian-mirrors.yaml, or its copy for a pinned rig). The plan names them, and the check below requires the
  part's run record to list each one.
- **Retries:** none by default, as the new runs have none. --retries N adds Harbor's own retry for agent setup timeouts
  (--max-retries N --retry-include AgentSetupTimeoutError). Harbor classes that error as retryable with no valid reward,
  and removes the failed attempt's folder before it retries, so the part keeps one trial per task. A retry can't beat a
  slow mirror path; the mirror overlay does.

The part's job is <label>-<suffix>__<harness>__<model>__named<N>, beside the job. Without --run, this prints the plan
(--json: as JSON) and runs nothing.

With --run, it runs the plan, then checks the part: every task's agent started; the part's rig commit, agent commit
and harness version are the job's; and its run record lists every overlay --extra-overlay added. It prints the job and the part joined with '+', as bench/h2h_report.py takes a
resumed run.

It refuses a job whose name says held-out, SWE-bench or team, without opening it. Exit codes: 0 (planned, or run and
checked), 1 (run, but the check failed), 2 (refused or bad input).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

OFF_LIMITS = re.compile(r"held-?out|swe-?bench|swebv|team", re.I)
RIGS_OWN = {"benchmark-block.yaml", "swe-bench-block.yaml", "meter.yaml", "labels.yaml"}   # bench/run.sh adds these itself


class Refused(Exception):
    pass


def load(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def git(rig: Path, *args: str) -> str:
    return subprocess.run(["git", "-C", str(rig), *args], capture_output=True, text=True, check=True).stdout.strip()


def never_started(job: Path, dev: set[str]) -> list[str]:
    """The development tasks whose trials never started, one entry a trial; other tasks' trials are never opened."""
    out = []
    for trial in sorted(p for p in job.iterdir() if p.is_dir()):
        task = trial.name.split("__")[0]
        if task not in dev:
            continue
        res = load(trial / "result.json")
        exc = (res.get("exception_info") or {}).get("exception_type")
        if exc and not (res.get("agent_execution") or {}).get("started_at"):
            out.append(task)
    return out


def tb2_overlays(rig: Path) -> set[str]:
    """The TB2 overlays the rig's own bench/run.sh adds (BENCH_OVERLAYS, from #156 on), by file name."""
    text = (rig / "bench" / "run.sh").read_text(encoding="utf-8", errors="replace")
    m = re.search(r"BENCH_OVERLAYS=\(([^)]*)\)", text)
    return set(re.findall(r"compose/([\w.-]+\.ya?ml)", m.group(1))) if m else set()


def versions(job: Path) -> set[str]:
    return {str((load(t / "result.json").get("agent_info") or {}).get("version")) for t in job.iterdir()
            if t.is_dir() and (t / "result.json").is_file()} - {"None"}


def plan(args: argparse.Namespace) -> dict:
    job, rig = args.job.resolve(), args.rig.resolve()
    if OFF_LIMITS.search(job.name):
        raise Refused("a job whose name says held-out, SWE-bench or team: refused, unread")
    rec = load(job / "invbench-run.json")
    if rec.get("benchmark") != "terminal-bench-2.0":
        raise Refused(f"{job.name}: not a Terminal-Bench 2.0 job by its run record")
    rig_commit = str(rec.get("rig_commit") or "")
    if rig_commit.endswith("+dirty"):
        raise Refused(f"{job.name} ran from a dirty rig ({rig_commit}): it can't be run again exactly")
    try:
        head = git(rig, "rev-parse", "HEAD")
        clean = subprocess.run(["git", "-C", str(rig), "diff", "--quiet", "HEAD", "--", "bench"]).returncode == 0
    except (OSError, subprocess.CalledProcessError):
        raise Refused(f"{rig} isn't a git checkout")
    if head != rig_commit:
        raise Refused(f"{rig} is at {head}, and it isn't at the job's rig commit {rig_commit}: check that commit out there")
    if not clean:
        raise Refused(f"{rig} has local changes in bench/")
    dev = set(load(args.splits).get("dev") or [])
    if not dev:
        raise Refused(f"{args.splits}: no development tasks")
    found = never_started(job, dev)
    tasks = sorted(set(found)) + [t for t in args.task if t not in found]
    counts = {found.count(t) for t in set(found)} | ({1} if args.task else set())
    if len(counts) > 1:
        raise Refused(f"tasks with different numbers of trials that never started ({sorted(counts)}): run them as separate parts")
    k = counts.pop() if counts else 1
    harness, model = str(rec.get("harness")), str(rec.get("model"))
    label = job.name.split("__")[0] + f"-{args.label_suffix}"
    job_name = f"{label}__{harness}__{model.replace('/', '-')}__named{len(tasks)}"
    env = {"INVBENCH_BENCHMARK": "terminal-bench-2.0"}
    for key, var in (("benchmark_block", "INVBENCH_BLOCK_BENCHMARK"), ("install_cache", "INVBENCH_INSTALL_CACHE"),
                     ("noninteractive", "INVBENCH_NONINTERACTIVE"), ("peak_hold", "INVBENCH_PEAK_HOLD")):
        if rec.get(key):
            env[var] = "1"
    own = RIGS_OWN | tb2_overlays(rig)
    overlays = []
    for path in rec.get("extra_compose") or []:
        name = Path(str(path)).name
        if name in own:
            continue
        here = rig / "bench" / "compose" / name
        mapped = here if ("bench/compose/" in str(path) and here.is_file()) else Path(str(path))
        if not mapped.is_file():
            raise Refused(f"the job's overlay {path} isn't here ({mapped})")
        overlays.append(str(mapped))
    added = []
    for extra in args.extra_overlay:
        if not extra.is_file():
            raise Refused(f"--extra-overlay {extra}: no such file")
        added.append(str(extra.resolve()))
    overlays += added
    if overlays:
        env["INVBENCH_EXTRA_COMPOSE"] = ":".join(overlays)
    opts = ["--concurrency", str(max(1, min(int(rec.get("concurrency") or 4), len(tasks) or 1)))]
    for t in tasks:
        opts += ["--task", t]
    agent_commit = rec.get("agent_source_commit")
    if harness == "invincible-agent" and agent_commit:
        opts += ["--agent-ref", str(agent_commit)]
    opts += ["--", "-k", str(k)]
    if args.retries > 0:
        opts += ["--max-retries", str(args.retries), "--retry-include", "AgentSetupTimeoutError"]
    if rec.get("model_route"):
        if args.cap is None:
            raise Refused(f"{job.name} went through the metering proxy: give --cap, the part's cap in USD")
        command = [str(rig / "bench" / "meter.sh"), "run", "--cap", str(args.cap), "--label", label, model, *opts]
    else:
        command = [str(rig / "bench" / "run.sh"), harness, model, "--job-name", job_name, *opts]
    part = job.parent / job_name
    return {"job": str(job), "tasks": tasks, "job_name": job_name, "part": str(part), "env": env, "command": command,
            "join": f"{job}+{part}", "rig_commit": rig_commit, "agent_source_commit": agent_commit, "versions": sorted(versions(job)),
            "extra_overlays": added}


def check(p: dict) -> list[str]:
    """What keeps the part from completing the run: its trials that never started, or its commits and version."""
    part = Path(p["part"])
    if not part.is_dir():
        return [f"no part's job at {part}"]
    problems = []
    done = {t.name.split("__")[0] for t in part.iterdir() if t.is_dir()
            and (load(t / "result.json").get("agent_execution") or {}).get("started_at")}
    problems += [f"{t}: its agent didn't start in the part either" for t in p["tasks"] if t not in done]
    rec = load(part / "invbench-run.json")
    if rec.get("rig_commit") != p["rig_commit"]:
        problems.append(f"the part's rig commit {rec.get('rig_commit')} isn't the job's {p['rig_commit']}")
    if rec.get("agent_source_commit") != p["agent_source_commit"]:
        problems.append(f"the part's agent commit {rec.get('agent_source_commit')} isn't the job's {p['agent_source_commit']}")
    if p["versions"] and not versions(part) <= set(p["versions"]):
        problems.append(f"the part's harness version {sorted(versions(part))} isn't the job's {p['versions']}")
    recorded = {os.path.realpath(str(x)) for x in rec.get("extra_compose") or []} | {str(x) for x in rec.get("extra_compose") or []}
    problems += [f"the part's record doesn't list the overlay {o}" for o in p["extra_overlays"] if o not in recorded]
    return problems


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description="Run again exactly a TB2 job's trials whose agent never started, as a part of that run.")
    ap.add_argument("job", type=Path)
    ap.add_argument("--rig", type=Path, required=True, help="a clean checkout of the job's rig commit")
    ap.add_argument("--splits", type=Path, required=True, help="bench/splits/tb2-2.0.json: only its development tasks are read")
    ap.add_argument("--task", action="append", default=[], help="a task to run again too, named, not read; repeatable")
    ap.add_argument("--label-suffix", default="rerun")
    ap.add_argument("--retries", type=int, default=0, help="Harbor's retries for agent setup timeouts (default 0: none)")
    ap.add_argument("--extra-overlay", type=Path, action="append", default=[])
    ap.add_argument("--cap", type=float, default=None, help="a metered job's part: its cap on the proxy, in USD")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--run", action="store_true")
    args = ap.parse_args(argv)
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", args.label_suffix):
        print("rerun_unstarted: --label-suffix takes lowercase letters, digits and '-'", file=sys.stderr)
        return 2
    try:
        p = plan(args)
    except Refused as e:
        print(f"rerun_unstarted: {e}", file=sys.stderr)
        return 2
    if not p["tasks"]:
        print(json.dumps(p, indent=1) if args.json else f"{p['job']}: no trial whose agent never started; nothing to run again")
        return 0
    if args.json and not args.run:
        print(json.dumps(p, indent=1))
        return 0
    print(f"{Path(p['job']).name}: {len(p['tasks'])} to run again: {', '.join(p['tasks'])}")
    print(f"  added overlays: {', '.join(p['extra_overlays']) or 'none'}")
    print("  " + " ".join(f"{k}={v}" for k, v in p["env"].items()) + " " + " ".join(p["command"]))
    if not args.run:
        print(f"  then join: {p['join']}")
        return 0
    if Path(p["part"]).exists():
        print(f"rerun_unstarted: {p['part']} exists already: give another --label-suffix", file=sys.stderr)
        return 2
    rc = subprocess.run(p["command"], env={**os.environ, **p["env"]}).returncode
    problems = check(p)
    if problems:
        print(f"the part didn't complete the run (its batch ended with {rc}):\n  " + "\n  ".join(problems))
        return 1
    print(f"the part completes the run (its batch ended with {rc}). For bench/h2h_report.py: {p['join']}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
