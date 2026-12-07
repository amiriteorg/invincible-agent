"""Harbor job plugin: at most 4 tasks at once on the host, counted across every rig job.

The host rule is at most 4 tasks at once. ``run.sh --concurrency`` and ``compare.sh`` keep one
invocation within it, but two invocations side by side (a comparison and another measurement)
could add up to more. This gate counts the tasks of every rig job on the host: each trial takes one
of the host's slots before its container starts and gives it back when the trial ends; while every
slot is taken, new trials wait. Trials already running are never stopped.

The number of slots is read at every attempt from ``BENCH_ROOT/state/host-slots.json``
(``{"slots": N}``; default 4, at most 4, 0 starts nothing new), so it can be lowered while jobs run,
for example to leave room for work that does not go through the rig. Slots are advisory file locks
(``flock``) under ``BENCH_ROOT/state/slots/``, held by the job's own process: if a job dies, the
kernel frees its slots. Waits are logged to ``<job dir>/slot-gate.jsonl`` and the summary reports
them.

First come, first served: a trial that has to wait leaves a ticket in ``state/slots/queue/`` (named
by its arrival time and its job's process), and a free slot goes to the oldest tickets first; a
newcomer takes one only when more slots are free than trials are waiting. Without the queue a freed
slot went to whoever asked first, nearly always the next trial of a running job or a job just
started, and on 7 Dec Invincible-agent's supplement job waited an hour while later jobs ran.
Tickets of a process that is gone are dropped; a job removes its own when it ends.

``bench/run.sh`` attaches it to every run.
"""

from __future__ import annotations

import asyncio
import fcntl
import json
import os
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

MAX_SLOTS = 4   # the host rule; the limit file can lower it, never raise it
QUEUE = "queue"   # under the lock dir: one ticket per waiting trial


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def read_limit(path: Path | None) -> int:
    """Slots allowed now: the limit file's ``slots`` (0..4), or 4 if it is absent or unreadable."""
    if path is None:
        return MAX_SLOTS
    try:
        value = int(json.loads(path.read_text(encoding="utf-8"))["slots"])
    except (OSError, ValueError, KeyError, TypeError):
        return MAX_SLOTS
    return max(0, min(MAX_SLOTS, value))


def _waiting(queue: Path) -> list[str]:
    """The live tickets, oldest first; a ticket whose process is gone is dropped."""
    out = []
    for ticket in sorted(p.name for p in queue.iterdir()):
        try:
            os.kill(int(ticket.split("-")[1]), 0)
        except (ValueError, IndexError, ProcessLookupError):
            (queue / ticket).unlink(missing_ok=True)
            continue
        except PermissionError:
            pass   # alive, another user's
        out.append(ticket)
    return out


def enqueue(lock_dir: Path, trial: str) -> str:
    """Leave a ticket for a trial that has to wait; its name sorts by arrival."""
    queue = lock_dir / QUEUE
    queue.mkdir(mode=0o700, parents=True, exist_ok=True)
    ticket = f"{time.time_ns():020d}-{os.getpid()}-{trial}"
    (queue / ticket).touch()
    return ticket


def try_take(lock_dir: Path, limit: int, ticket: str | None = None) -> tuple[int | None, int]:
    """Take a free slot if fewer than ``limit`` are taken host-wide and it is this trial's turn:
    (fd or None, slots taken).

    Takers queue on ``gate.lock``, so two jobs never both see the same count. A slot is taken while
    some open file description holds an exclusive flock on ``slot-<i>``; locks on separate opens
    conflict even within one process, so this also counts this process's own trials. Waiting
    trials hold tickets (``enqueue``): a slot goes to the oldest first, and a trial without one
    (a newcomer) takes a slot only if more are free than trials are waiting."""
    with (lock_dir / "gate.lock").open("a") as gate:
        fcntl.flock(gate, fcntl.LOCK_EX)
        queue = lock_dir / QUEUE
        waiting = _waiting(queue) if queue.is_dir() else []
        ahead = waiting.index(ticket) if ticket in waiting else len(waiting)
        free: list[int] = []
        busy = 0
        for i in range(MAX_SLOTS):
            fd = os.open(lock_dir / f"slot-{i}", os.O_RDWR | os.O_CREAT, 0o600)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                os.close(fd)
                busy += 1
                continue
            free.append(fd)
        taken = free.pop(0) if free and ahead < limit - busy else None
        for fd in free:
            os.close(fd)   # closing a descriptor releases its lock
        if taken is not None and ticket:
            (queue / ticket).unlink(missing_ok=True)
        return taken, busy


class SlotGate(BaseJobPlugin):
    """Hold each trial at its start until a host slot is free; free it when the trial ends."""

    def __init__(
        self,
        lock_dir: str = "/srv/invincible-bench/state/slots",
        limit_file: str = "/srv/invincible-bench/state/host-slots.json",
        poll_sec: float = 10.0,
        log_name: str = "slot-gate.jsonl",
        **kwargs: Any,
    ):
        super().__init__(**kwargs)
        self.lock_dir = Path(lock_dir)
        self.limit_file = Path(limit_file) if limit_file else None
        self.poll_sec = float(poll_sec)
        if self.poll_sec <= 0:
            raise ValueError("poll_sec must be positive")
        self.log_name = str(log_name)
        self._log_path: Path | None = None
        self._held: dict[str, int] = {}
        self._tickets: dict[str, str] = {}
        self._waits = 0

    def _log(self, record: dict[str, Any]) -> None:
        if self._log_path is None:
            return
        with self._log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps({"at": _now(), **record}) + "\n")

    async def on_job_start(self, job: "Job") -> None:
        self.lock_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        job_dir = Path(job.job_dir)
        job_dir.mkdir(parents=True, exist_ok=True)
        self._log_path = job_dir / self.log_name
        self._log({"event": "armed", "limit": read_limit(self.limit_file), "max": MAX_SLOTS})
        job.on_trial_started(self._take)
        job.on_trial_ended(self._give_back)

    async def _take(self, event: "TrialHookEvent") -> None:
        trial = event.trial_name
        if trial in self._held:
            return
        started = time.monotonic()
        waiting = False
        try:
            while True:
                limit = read_limit(self.limit_file)
                fd, busy = await asyncio.to_thread(try_take, self.lock_dir, limit, self._tickets.get(trial))
                if fd is not None:
                    self._held[trial] = fd
                    self._tickets.pop(trial, None)
                    if waiting:
                        waited = round(time.monotonic() - started, 1)
                        self._log({"event": "take", "trial": trial, "waited_sec": waited})
                        print(f"[slot-gate] {trial} started after {waited:.0f}s", file=sys.stderr, flush=True)
                    return
                if not waiting:
                    waiting = True
                    self._waits += 1
                    self._tickets[trial] = await asyncio.to_thread(enqueue, self.lock_dir, trial)
                    self._log({"event": "wait", "trial": trial, "busy": busy, "limit": limit})
                    print(f"[slot-gate] holding {trial}: {busy} tasks running on the host, limit {limit}",
                          file=sys.stderr, flush=True)
                await asyncio.sleep(self.poll_sec)
        finally:
            ticket = self._tickets.pop(trial, None)   # cancelled while waiting: leave the queue
            if ticket:
                (self.lock_dir / QUEUE / ticket).unlink(missing_ok=True)

    async def _give_back(self, event: "TrialHookEvent") -> None:
        fd = self._held.pop(event.trial_name, None)
        if fd is not None:
            os.close(fd)

    async def on_job_end(self, job_result: "JobResult") -> None:
        for fd in self._held.values():
            os.close(fd)
        self._held.clear()
        for ticket in self._tickets.values():
            (self.lock_dir / QUEUE / ticket).unlink(missing_ok=True)
        self._tickets.clear()
        self._log({"event": "job-end", "waits": self._waits})
