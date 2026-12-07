"""Reconcile a comparison's spend ledger with what its job folders now count.

    python -m invbench.ledger reconcile --ledger LEDGER JOB_DIR... [--apply]

The spend gate (``invbench.spend_gate``) prices each trial when it ends, from the token counts
Harbor has then. Some of those counts were wrong at the time and are right in the summaries now:
dsh's adapter counted each model response twice (fixed in 654cba7), and Goose's runs cut off
before their final line had none (read from Goose's session store since 9f97401). The cap checks
read the ledger, so the ledger has to agree with the summaries too.

This compares each trial's ledger cost (every entry for it, earlier corrections included) with the
cost ``invbench.summarize`` computes from the job folder now, at the same list prices by the time
the trial's agent ran. With ``--apply`` it appends one correction line per trial that differs:
``{"event": "correction", "cost_usd": <recounted - recorded>, "recorded", "recounted", "reason"}``.
Nothing already in the ledger is changed, so the history stays readable; running it again finds
nothing left to correct. A trial the summary cannot price keeps its ledger entry (an estimate).
"""

from __future__ import annotations

import argparse
import json
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from invbench.summarize import DEFAULT_PRICES, PriceBook, summarize

try:
    from filelock import FileLock
except ImportError:   # stdlib-only environments (tests): no other writer to wait for
    from contextlib import nullcontext as FileLock  # type: ignore[assignment]

TOLERANCE_USD = 1e-6


def read_entries(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    out = []
    for line in path.read_text(encoding="utf-8").splitlines():
        try:
            out.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return out


def corrections(ledger: Path, job_dir: Path, prices: PriceBook) -> list[dict[str, Any]]:
    """The correction lines that would bring this job's ledger entries in line with its summary."""
    recorded: dict[str, float] = defaultdict(float)
    estimated: dict[str, bool] = {}
    for e in read_entries(ledger):
        if e.get("job") == job_dir.name and e.get("trial") and "cost_usd" in e:
            recorded[e["trial"]] += float(e.get("cost_usd") or 0)
            if e.get("event") != "correction":
                estimated[e["trial"]] = bool(e.get("estimated"))
    out = []
    for t in summarize(job_dir, prices)["trials"]:
        trial, recount = t.get("trial"), t.get("cost_usd_computed")
        if trial not in recorded or recount is None:
            continue
        delta = recount - recorded[trial]
        if abs(delta) > TOLERANCE_USD:
            out.append({
                "at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                "job": job_dir.name, "trial": trial, "event": "correction",
                "cost_usd": round(delta, 6), "recorded": round(recorded[trial], 6),
                "recounted": round(recount, 6), "estimated": False,
                "corrects_estimate": estimated.get(trial, False),
                "reason": "recounted from the job folder by invbench.summarize"
                          + (f" ({t['usage_source']})" if t.get("usage_source") else ""),
            })
    return out


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("reconcile")
    r.add_argument("--ledger", type=Path, required=True)
    r.add_argument("job_dirs", type=Path, nargs="+")
    r.add_argument("--prices", type=Path, default=DEFAULT_PRICES)
    r.add_argument("--apply", action="store_true", help="append the corrections to the ledger")
    args = parser.parse_args(argv)
    prices = PriceBook.load(args.prices)
    found = []
    for job_dir in args.job_dirs:
        fixes = corrections(args.ledger, job_dir, prices)
        found += fixes
        print(f"{job_dir.name}: {len(fixes)} trials differ, {sum(f['cost_usd'] for f in fixes):+.4f} USD")
    if args.apply and found:
        with FileLock(str(args.ledger) + ".lock"):
            with args.ledger.open("a", encoding="utf-8") as fh:
                for fix in found:
                    fh.write(json.dumps(fix) + "\n")
        print(f"appended {len(found)} corrections to {args.ledger}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
