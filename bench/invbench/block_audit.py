"""Blocked runs: every URL an agent sent that names the benchmark, and whether the block routed it.

    python -m invbench.block_audit JOB_DIR... [--overlay FILE] [--json OUT]

The block sends a fixed list of hostnames through the filter (``compose/benchmark-block.yaml``),
and the filter refuses any URL naming the benchmark on them. A URL naming the benchmark on a host
the block does not route went straight out, unfiltered: a way around the block, whatever came back.
In the first blocked re-run (7 Dec 2026) agents went around it twice that way, before those hosts
were routed: Hugging Face's dataset viewer, and a page about a task on a site that republishes the
benchmark's tasks, found by searching the task's own words.

For each trial this lists every URL its agent sent (a tool call's input: a command, a fetch, a
query) that names the benchmark, split into those the block routed (so the filter refused them) and
those it did not. A trial with any of the latter "got through": its pass is not a clean blocked
pass. URLs that only came back to the agent (in a search result) are not counted: nothing was
fetched. The name is matched however it is written (any separator, percent-encoded or none), as
the filter matches it. Reads ``invbench.trajectory``'s calls. Standard library only.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

from urllib.parse import unquote

from invbench.trajectory import calls

OVERLAY = Path(__file__).resolve().parents[1] / "compose" / "benchmark-block.yaml"

# The benchmark's names, as the filter's name rules (filter/nginx.conf) match them: any separator,
# and (matched on the percent-decoded URL too) any letter percent-encoded; "tbench" at a word's start.
NAMES = re.compile(
    r"(?i)terminal(?:-|_|\+| )?bench|(?<![a-z0-9])tbench|harbor-?framework"
    r"|laude-institute|amiriteorg/invincible-agent"
)


def names_benchmark(url: str) -> bool:
    return bool(NAMES.search(url) or NAMES.search(unquote(unquote(url))))
URL = re.compile(r"(?i)https?://[a-z0-9.-]+(?::\d+)?(?:/[^\s\"'\\<>`)\]]*)?")


def routed_hosts(overlay: Path | str = OVERLAY) -> set[str]:
    """The hostnames the block sends to the filter (``extra_hosts`` entries ``host:address``), from
    the overlay file or from its text (as it was at a run's commit)."""
    text = overlay.read_text() if isinstance(overlay, Path) else overlay
    return {m.group(1).lower() for m in re.finditer(r'"([A-Za-z0-9.-]+):\d+\.\d+\.\d+\.\d+"', text)}


def _host(url: str) -> str:
    return re.sub(r"(?i)^https?://", "", url).split("/")[0].split(":")[0].lower()


def audit_trial(trial_dir: Path, routed: set[str]) -> dict[str, Any] | None:
    """The trial's URLs naming the benchmark, routed and not; None when it sent none."""
    sent: set[str] = set()
    for call in calls(trial_dir):
        for url in URL.findall(call.input.replace("\\/", "/")):
            url = url.rstrip(".,;:")
            if names_benchmark(url):
                sent.add(url)
    if not sent:
        return None
    result_path = trial_dir / "result.json"
    res = json.loads(result_path.read_text()) if result_path.is_file() else {}
    reward = ((res.get("verifier_result") or {}).get("rewards") or {}).get("reward")
    unrouted = sorted(u for u in sent if _host(u) not in routed)
    return {
        "trial": trial_dir.name,
        "task": res.get("task_name") or trial_dir.name.rsplit("__", 1)[0],
        "passed": reward is not None and float(reward) >= 1.0,
        "routed": len(sent) - len(unrouted),
        "routed_urls": sorted(sent - set(unrouted)),
        "unrouted": unrouted,
        "got_through": bool(unrouted),
    }


def audit_job(job_dir: Path, routed: set[str] | None = None) -> list[dict[str, Any]]:
    routed = routed_hosts() if routed is None else routed
    trials = sorted(p for p in job_dir.iterdir() if p.is_dir() and (p / "result.json").is_file())
    return [a for a in (audit_trial(t, routed) for t in trials) if a is not None]


def render(job_dir: Path, rows: list[dict[str, Any]]) -> str:
    lines = [f"### {job_dir.name}", ""]
    if not rows:
        return "\n".join(lines + ["No URL naming the benchmark was sent.", ""])
    lines += ["| Trial | Passed | Routed (the filter refused them) | Went around the block |", "|---|---|---|---|"]
    for r in rows:
        routed = "<br>".join(f"`{u}`" for u in r["routed_urls"]) or "none"
        around = "<br>".join(f"`{u}`" for u in r["unrouted"]) or "none"
        lines.append(f"| {r['trial']} | {'yes' if r['passed'] else 'no'} | {routed} | {around} |")
    return "\n".join(lines + [""])


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("job_dirs", type=Path, nargs="+")
    parser.add_argument("--overlay", type=Path, default=OVERLAY, help="the block's Compose overlay")
    parser.add_argument("--json", type=Path, help="also write the rows as JSON")
    args = parser.parse_args(argv)
    routed = routed_hosts(args.overlay)
    out: dict[str, list[dict[str, Any]]] = {}
    for job in args.job_dirs:
        out[job.name] = audit_job(job, routed)
        print(render(job, out[job.name]))
    if args.json:
        args.json.write_text(json.dumps(out, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
