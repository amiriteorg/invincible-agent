"""Harbor job plugin: start no trial that could run into the model provider's peak window.

DeepSeek charges double from 01:00 to 04:00 and from 06:00 to 10:00 UTC on weekdays
(``bench/prices.json``). Runs meant to be compared at the off-peak price hold rather than cross into
that window. Before a trial starts (after the CI gate, and before it queues for a host slot, so a
held trial takes no slot from one that can still run), this plugin works out when the trial could
end at the latest: now, plus a setup allowance (the container and the harness install), plus the
task's agent time limit (``[agent] timeout_sec`` in its ``task.toml``, times the job's timeout
multiplier). If that reaches into a peak window, the trial is held until the next moment from which
the whole stretch fits off-peak. The agent cannot run past its limit and the verifier after it calls
no model, so none of the model requests of a trial it lets start falls in a peak window. Short
tasks keep starting until just before the window; only those that could not finish wait. Every
hold is logged to ``<job dir>/peak-gate.jsonl`` and the summary reports how long the gate was
closed. A model without a peak schedule (or no model: the oracle) is never held.

``bench/run.sh`` attaches it with ``INVBENCH_PEAK_HOLD=1``.
"""

from __future__ import annotations

import asyncio
import json
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable

from harbor.models.job.plugin import BaseJobPlugin

from invbench.analysis import task_timeouts
from invbench.summarize import DEFAULT_PRICES, PriceBook

if TYPE_CHECKING:
    from harbor.job import Job
    from harbor.models.job.result import JobResult
    from harbor.trial.hooks import TrialHookEvent

DEFAULT_LIMIT_SEC = 3600.0   # a task whose limit is unknown counts as the longest known, or this


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _stamp(moment: datetime) -> str:
    return moment.isoformat(timespec="seconds")


class PeakGate(BaseJobPlugin):
    """Hold each trial at its start while its latest possible end falls in a peak window."""

    def __init__(
        self,
        prices: str | None = None,
        tasks_dir: str | None = None,
        setup_allowance_sec: float = 600.0,
        poll_sec: float = 60.0,
        log_name: str = "peak-gate.jsonl",
        **kwargs: Any,
    ):
        super().__init__(**kwargs)
        self.prices = PriceBook.load(Path(prices) if prices else DEFAULT_PRICES)
        self.tasks_dir = Path(tasks_dir) if tasks_dir else Path.home() / ".cache" / "harbor" / "tasks"
        self.setup_allowance = float(setup_allowance_sec)
        self.poll_sec = float(poll_sec)
        if self.poll_sec <= 0 or self.setup_allowance < 0:
            raise ValueError("poll_sec must be positive and setup_allowance_sec not negative")
        self.log_name = str(log_name)
        self.clock: Callable[[], datetime] = _utcnow
        self.entry: dict[str, Any] | None = None
        self.limits: dict[str, float] = {}
        self.multiplier = 1.0
        self._log_path: Path | None = None
        self._holds = 0

    def _log(self, record: dict[str, Any]) -> None:
        if self._log_path is None:
            return
        with self._log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps({"at": _stamp(_utcnow()), **record}) + "\n")

    def limit_sec(self, task: str) -> float:
        """The task's agent time limit in seconds, times the job's multiplier."""
        if task not in self.limits:
            self.limits = task_timeouts(self.tasks_dir) if self.tasks_dir.is_dir() else {}
        known = [v for v in self.limits.values() if v > 0]
        limit = self.limits.get(task) or (max(known) if known else DEFAULT_LIMIT_SEC)
        return limit * self.multiplier

    def clear_at(self, task: str, now: datetime) -> datetime:
        """When a trial of this task may start: ``now`` when its latest end is off-peak."""
        assert self.entry is not None
        return self.prices.off_peak_start(self.entry, now, self.setup_allowance + self.limit_sec(task))

    async def on_job_start(self, job: "Job") -> None:
        job_dir = Path(job.job_dir)
        job_dir.mkdir(parents=True, exist_ok=True)
        self._log_path = job_dir / self.log_name
        agents = getattr(job.config, "agents", None) or []
        model = getattr(agents[0], "model_name", None) if agents else None
        entry = self.prices.lookup(model)
        scheduled = bool(entry and self.prices.schedules.get(entry.get("schedule", "")))
        self.multiplier = float(getattr(job.config, "timeout_multiplier", 1.0) or 1.0)
        self._log({"event": "armed", "model": model, "peak_schedule": scheduled,
                   "setup_allowance_sec": self.setup_allowance, "timeout_multiplier": self.multiplier})
        if scheduled:
            self.entry = entry
            job.on_trial_started(self._hold_off_peak)

    async def _hold_off_peak(self, event: "TrialHookEvent") -> None:
        trial = event.trial_name
        task = trial.rsplit("__", 1)[0]
        now = self.clock()
        clear = self.clear_at(task, now)
        if clear <= now:
            return
        started = time.monotonic()
        self._holds += 1
        span = round(self.setup_allowance + self.limit_sec(task))
        self._log({"event": "hold", "trial": trial, "task": task, "span_sec": span, "until": _stamp(clear)})
        print(f"[peak-gate] holding {trial} until {clear:%a %H:%M} UTC: its {span // 60} min could reach the "
              f"provider's peak window", file=sys.stderr, flush=True)
        while True:
            now = self.clock()
            clear = self.clear_at(task, now)
            if clear <= now:
                break
            await asyncio.sleep(min(self.poll_sec, max(1.0, (clear - now).total_seconds())))
        held = round(time.monotonic() - started, 1)
        self._log({"event": "release", "trial": trial, "held_sec": held})
        print(f"[peak-gate] released {trial} after {held:.0f}s", file=sys.stderr, flush=True)

    async def on_job_end(self, job_result: "JobResult") -> None:
        self._log({"event": "job-end", "holds": self._holds})
