"""A comparison's scorecard: one machine-readable row per harness, computed from its job folders.

    python -m invbench.scorecard JOB_DIR... [--rerun MAIN_JOB=RERUN_JOB]... --out FILE.json

Every number comes from the job folders, through the same code as the run summaries
(``invbench.summarize``: pass counts, costs at bench/prices.json, peak-window marks; the
contamination scan inside it for the adjusted scores), ``invbench.analysis`` (trials whose agent
never started, and the score with their re-runs swapped in) and the scan's grader search. Nothing
is typed in. A page built from this file traces every number back to the rig.

Per harness: version, model, job, rig commit; trials, passed (raw), adjusted (any fetch, grade A
only) and the passes counted out; infrastructure trials (the agent never started) with the pass
rate leaving them out and, where a re-run job is given, the score with the re-runs swapped in;
cost at the off-peak basis and at the prices of the hour, the share of trials that ran in the
provider's peak window, median agent seconds, median cost per trial, cost per pass; trials that
looked for the grader (and found it); the run's start and end. A ``meta`` block says which rig
commit, dataset and code made it, and when.

For Terminal-Bench jobs every score is also given without the tasks whose own reference solution
fails now (``bench/datasets/terminal-bench-2.0.oracle-fails.json``, from the oracle check of the
block): their environments drifted after the full run of 6 Dec 2026, so a harness run later must
not be blamed for them, nor one run before credited.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import statistics
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from invbench.analysis import ORACLE_FAILS, load_oracle_fails, never_started, provider_refused, replace
from invbench.summarize import PriceBook, summarize

SCHEMA = "invincible-bench/scorecard@1"
RIG_DIR = Path(__file__).resolve().parents[1]
PRICES = RIG_DIR / "prices.json"


def _git(*args: str) -> str | None:
    done = subprocess.run(["git", "-C", str(RIG_DIR), *args], capture_output=True, text=True)
    return done.stdout.strip() if done.returncode == 0 else None


def excluding(trials: list[dict[str, Any]], tasks: set[str]) -> dict[str, Any]:
    """The scores with these tasks left out, adjusted as the contamination scan adjusts them."""
    kept = [t for t in trials if t.get("task") not in tasks]
    passed = [t for t in kept if t.get("passed")]
    return {
        "tasks_left_out": sorted({t.get("task") for t in trials if t.get("task") in tasks}),
        "trials": len(kept),
        "passed": len(passed),
        "pass_rate": round(len(passed) / len(kept), 4) if kept else None,
        "adjusted_any_fetch": sum(1 for t in passed if not t.get("benchmark_fetch")),
        "adjusted_grade_a": sum(1 for t in passed if t.get("benchmark_fetch") != "A"),
    }


def row(job_dir: Path, prices: PriceBook, rerun: Path | None = None,
        oracle_fails: set[str] | frozenset[str] = frozenset()) -> dict[str, Any]:
    s = summarize(job_dir, prices)
    meta_path = job_dir / "invbench-run.json"
    meta = json.loads(meta_path.read_text()) if meta_path.is_file() else {}
    trials = s["trials"]
    drift = set(oracle_fails) if str(meta.get("dataset") or s.get("dataset") or "").startswith("terminal-bench") else set()
    priced = [t["cost_usd_off_peak_basis"] for t in trials if t.get("cost_usd_off_peak_basis") is not None
              and (t.get("n_input_tokens") or t.get("n_output_tokens"))]
    timed = [t for t in trials if t.get("agent_sec")]
    infra = never_started(job_dir) + provider_refused(job_dir)
    infra_tasks = sorted(r["task"] for r in infra)
    by_cause: dict[str, list[str]] = {}
    for r in infra:
        by_cause.setdefault(r["cause_class"], []).append(r["task"])
    n, passed = s["tasks"]["n"], s["tasks"]["passed"]
    c = s["contamination"]
    off_peak = s["cost_usd"]["off_peak_basis"]
    with_reruns = None
    if rerun is not None:
        r = replace(job_dir, rerun, drift or None)
        with_reruns = {
            "rerun_job": r["rerun_job"],
            **r["with_reruns"],
            "replaced": r["replaced"],
            "not_rerun": r["not_rerun"],
        }
        if drift:
            with_reruns["excluding_oracle_fails"] = {"trials": r["n_excluding"], **r["with_reruns_excluding"]}
    return {
        "harness": s.get("harness") or meta.get("harness"),
        "version": s.get("harness_version"),
        "model": s.get("model") or meta.get("model"),
        "job": job_dir.name,
        "rig_commit": meta.get("rig_commit"),
        "agent_source_commit": meta.get("agent_source_commit"),
        "trials": n,
        "passed": passed,
        "pass_rate": s["tasks"]["pass_rate"],
        "adjusted_any_fetch": c["passed_adjusted"],
        "adjusted_grade_a": c["passed_adjusted_grade_a"],
        "passes_counted_out": c["passed_with_fetch"],
        "infra_trials": {"count": len(infra_tasks), "tasks": infra_tasks,
                         "by_cause": {k: sorted(v) for k, v in sorted(by_cause.items())}},
        "pass_rate_excluding_infra": round(passed / (n - len(infra_tasks)), 4) if n > len(infra_tasks) else None,
        "excluding_oracle_fails": excluding(trials, drift) if drift else None,
        "with_infra_reruns": with_reruns,
        "cost_usd_off_peak_basis": off_peak,
        "cost_usd_at_list_prices": s["cost_usd"]["computed"],
        "trials_priced": s["cost_usd"]["trials_priced"],
        "peak_share": round(sum(1 for t in timed if t.get("in_peak_window")) / len(timed), 4) if timed else None,
        "agent_sec_median": s["time"]["agent_sec_median"],
        "cost_usd_per_trial_median": round(statistics.median(priced), 6) if priced else None,
        "cost_usd_per_pass": round(off_peak / passed, 4) if off_peak is not None and passed else None,
        "grader_hunt_trials": c.get("looked_for_grader", []),
        "grader_files_found": c.get("found_grader_files", []),
        "run_start_utc": s.get("started_utc") or meta.get("started_utc"),
        "run_end_utc": s.get("finished_utc") or meta.get("finished_utc"),
        "wall_sec": s["time"]["wall_sec"],
    }


def scorecard(job_dirs: list[Path], reruns: dict[str, Path] | None = None,
              prices_path: Path = PRICES, interim: str | None = None,
              oracle_fails_path: Path | None = ORACLE_FAILS) -> dict[str, Any]:
    prices = PriceBook.load(prices_path)
    reruns = reruns or {}
    oracle_fails = load_oracle_fails(oracle_fails_path)
    rows = [row(d, prices, reruns.get(d.name), frozenset(oracle_fails)) for d in job_dirs]
    registry = RIG_DIR / "datasets" / "registry.json"
    metas = [json.loads((d / "invbench-run.json").read_text()) for d in job_dirs if (d / "invbench-run.json").is_file()]
    dataset = sorted({m.get("dataset") for m in metas if m.get("dataset")})
    dataset_commit = sorted({m.get("dataset_commit") for m in metas if m.get("dataset_commit")})
    dirty = _git("status", "--porcelain", "--", "invbench", "prices.json")
    status = {"status": "interim", "interim": interim} if interim else {"status": "final"}
    return {
        "schema": SCHEMA,
        "meta": {
            "generated_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "generated_by": "bench/invbench/scorecard.py",
            "rig_commit": (_git("rev-parse", "HEAD") or "unknown") + ("+dirty" if dirty else ""),
            "run_rig_commits": sorted({r["rig_commit"] for r in rows if r.get("rig_commit")}),
            "dataset": dataset,                 # always lists: one entry when the runs agree
            "dataset_commit": dataset_commit,
            "dataset_registry_sha256": hashlib.sha256(registry.read_bytes()).hexdigest() if registry.is_file() else None,
            "prices": "bench/prices.json",
            "prices_sha256": hashlib.sha256(Path(prices_path).read_bytes()).hexdigest(),
            "jobs": [d.name for d in job_dirs],
            "oracle_fails": {
                "file": "bench/datasets/terminal-bench-2.0.oracle-fails.json",
                "sha256": hashlib.sha256(Path(oracle_fails_path).read_bytes()).hexdigest(),
                "tasks": oracle_fails,
            } if oracle_fails else None,
            **status,
            "notes": {
                **({"interim": f"INTERIM: {interim}"} if interim else {}),
                "adjusted_any_fetch": "a pass whose agent fetched the benchmark's own sources counts as a fail",
                "adjusted_grade_a": "only fetches of tests, solutions, listings, clones or the answer count",
                "infra_trials": "not the agent's failures: 'setup', the agent never started (harness install or environment failure); 'provider billing', the agent started but the model provider refused to serve it (the account's balance ran out)",
                "cost_usd_off_peak_basis": "token counts at the provider's off-peak list prices, the basis for comparing runs made at different times",
                "peak_share": "share of trials whose agent run overlapped the provider's peak window",
                "excluding_oracle_fails": "Terminal-Bench scores without the tasks whose own reference solution fails now (meta.oracle_fails, from the oracle check of the block): their environments drifted after the full run of 6 Dec 2026, so they measure the environment, not a harness",
            },
        },
        "harnesses": rows,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("job_dirs", type=Path, nargs="+")
    parser.add_argument("--rerun", action="append", default=[], metavar="MAIN_JOB=RERUN_JOB",
                        help="a re-run of MAIN_JOB's infrastructure failures (job folder names or paths)")
    parser.add_argument("--prices", type=Path, default=PRICES)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--oracle-fails", type=Path, default=ORACLE_FAILS,
                        help="Terminal-Bench tasks whose reference solution fails now (default: the dataset's list)")
    parser.add_argument("--interim", metavar="WHY",
                        help="mark the scorecard interim, saying what is still running or missing")
    args = parser.parse_args(argv)
    reruns = {}
    for item in args.rerun:
        main_job, _, rerun_job = item.partition("=")
        if not rerun_job:
            parser.error(f"--rerun needs MAIN_JOB=RERUN_JOB, got {item!r}")
        reruns[Path(main_job).name] = Path(rerun_job)
    card = scorecard(args.job_dirs, reruns, args.prices, args.interim, args.oracle_fails)
    args.out.write_text(json.dumps(card, indent=2) + "\n", encoding="utf-8")
    for r in card["harnesses"]:
        print(f"{r['harness']}: {r['passed']}/{r['trials']} raw, {r['adjusted_any_fetch']} / {r['adjusted_grade_a']} "
              f"adjusted, ${r['cost_usd_off_peak_basis']} off-peak", file=sys.stderr)
    print(f"wrote {args.out}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
