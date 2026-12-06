"""Harbor job plugin: start no new task while a CI job runs on the host.

Ultra also runs CI: GitHub Actions runners and a Forgejo runner. On 5 Dec 2026 a CI gate there timed
out beside an unrelated heavy job. So before a trial starts its container, this plugin checks for
CI work and, while there is some, holds the trial. Trials already running carry on; the rig only
stops *starting* tasks. Every hold is logged to ``<job dir>/ci-gate.jsonl`` and the summary reports
how long the gate was closed.

CI work means:
- a GitHub Actions job: a ``Runner.Worker`` process (``pgrep -x Runner.Worker``), the check the
  host's owner asked for;
- a Forgejo/Gitea Actions job: a running container named ``FORGEJO-ACTIONS-TASK-*`` or
  ``GITEA-ACTIONS-TASK-*``, the names those runners give their job containers.

``bench/run.sh`` attaches it: ``--plugin invbench.ci_gate:CiGate --pk poll_sec=30``.
"""

from __future__ import annotations

import asyncio
import json
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any

from harbor.models.job.plugin import BaseJobPlugin

if TYPE_CHECKING:
    from harbor.job import Job
    from harbor.models.job.result import JobResult
    from harbor.trial.hooks import TrialHookEvent

FORGEJO_JOB_PREFIXES = ("FORGEJO-ACTIONS-TASK", "GITEA-ACTIONS-TASK")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def ci_busy() -> str | None:
    """Describe the CI work running on this host, or return None when there is none.

    A failed process check counts as busy (fail closed): holding a trial is cheap, starving a CI
    job is not. The Forgejo check is best effort: if Docker cannot be asked, only the
    ``Runner.Worker`` check decides.
    """
    try:
        found = subprocess.run(
            ["pgrep", "-x", "Runner.Worker"], capture_output=True, text=True, timeout=15
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return f"cannot run pgrep ({exc.__class__.__name__})"
    if found.returncode == 0:
        return "GitHub Actions job (Runner.Worker pid " + ",".join(found.stdout.split()) + ")"
    if found.returncode != 1:
        return f"pgrep failed with exit {found.returncode}"

    try:
        listed = subprocess.run(
            ["docker", "ps", "--format", "{{.Names}}"],
            capture_output=True,
            text=True,
            timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    for name in listed.stdout.split():
        if name.startswith(FORGEJO_JOB_PREFIXES):
            return f"Forgejo Actions job (container {name})"
    return None


class CiGate(BaseJobPlugin):
    """Hold each trial at its start while :func:`ci_busy` reports CI work."""

    def __init__(self, poll_sec: float = 30.0, log_name: str = "ci-gate.jsonl", **kwargs: Any):
        super().__init__(**kwargs)
        self.poll_sec = float(poll_sec)
        if self.poll_sec <= 0:
            raise ValueError("poll_sec must be positive")
        self.log_name = str(log_name)
        self._log_path: Path | None = None
        self._holds = 0

    def _log(self, record: dict[str, Any]) -> None:
        if self._log_path is None:
            return
        with self._log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps({"at": _now(), **record}) + "\n")

    async def on_job_start(self, job: "Job") -> None:
        if shutil.which("pgrep") is None:
            raise RuntimeError("invbench CiGate needs pgrep (procps) on the host")
        job_dir = Path(job.job_dir)
        job_dir.mkdir(parents=True, exist_ok=True)
        self._log_path = job_dir / self.log_name
        self._log({"event": "armed", "poll_sec": self.poll_sec})
        job.on_trial_started(self._hold_while_ci_runs)

    async def _hold_while_ci_runs(self, event: "TrialHookEvent") -> None:
        reason = await asyncio.to_thread(ci_busy)
        if reason is None:
            return
        trial = event.trial_name
        started = time.monotonic()
        self._holds += 1
        self._log({"event": "hold", "trial": trial, "reason": reason})
        print(f"[ci-gate] holding {trial}: {reason}", file=sys.stderr, flush=True)
        while reason is not None:
            await asyncio.sleep(self.poll_sec)
            reason = await asyncio.to_thread(ci_busy)
        held = round(time.monotonic() - started, 1)
        self._log({"event": "release", "trial": trial, "held_sec": held})
        print(f"[ci-gate] released {trial} after {held:.0f}s", file=sys.stderr, flush=True)

    async def on_job_end(self, job_result: "JobResult") -> None:
        self._log({"event": "job-end", "holds": self._holds})
