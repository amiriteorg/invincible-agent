"""Harbor job plugin: keep a running spend total and stop or pause a comparison at a cap.

Every finished trial is priced from its token counts at list price (``prices.json``, by the time
its agent ran) and appended to a ledger shared by all jobs of one comparison. Then:

- if this job's total passes ``job_cap_usd``, the job stops at once: the plugin sends its own
  Harbor process SIGTERM, which cancels the running trials (``spend-gate.jsonl`` says why);
- if the ledger's total passes the comparison cap, new trials are held, like the CI gate holds
  them, until the cap is raised. The cap is read from ``cap_file`` (JSON ``{"total_cap_usd": N}``)
  on every check, so raising it there resumes the comparison without a restart. While the file
  can't be read, the last cap read from it stays, and the gate says so.

A trial without token counts, or with only zeros (an agent cut off before it reported usage), is
charged at the job's own cost per agent-second so far, or ``fallback_usd_per_agent_sec``, and
marked as an estimate.
Only finished trials are counted, so trials still running can overshoot a cap by their own cost.

With ``balance_key_env`` set (the variable holding the model key), new trials are also held while
the provider says the account is not available, refuses the key, or holds less than
``balance_reserve_usd`` (``invbench.balance``; checked at most every ``balance_every_sec``, and on
every poll while held). A dry account then stops new trials instead of failing them, as it did on
6 Dec at 23:37 UTC. The hold is written to ``balance_hold_file`` until it lifts. A check nobody
answers holds nothing: ``bench/run.sh`` confirmed the balance when the job started.

``bench/run.sh`` attaches it with the ledger, caps and cap file from its environment.
"""

from __future__ import annotations

import asyncio
import json
import math
import os
import signal
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any

from filelock import FileLock

from harbor.models.job.plugin import BaseJobPlugin

from invbench import balance
from invbench.summarize import DEFAULT_PRICES, PriceBook, parse_ts

if TYPE_CHECKING:
    from harbor.job import Job
    from harbor.models.job.result import JobResult
    from harbor.trial.hooks import TrialHookEvent


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def read_ledger(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    entries = []
    for line in path.read_text(encoding="utf-8").splitlines():
        try:
            entries.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return entries


def ledger_totals(entries: list[dict[str, Any]], job: str) -> tuple[float, float]:
    """(this job's total, everyone's total) in USD."""
    job_total = sum(float(e.get("cost_usd") or 0) for e in entries if e.get("job") == job)
    return job_total, sum(float(e.get("cost_usd") or 0) for e in entries)


def price_trial(result: Any, model: str | None, prices: PriceBook) -> tuple[float | None, float | None]:
    """(cost in USD or None if no token counts, agent seconds or None) for a trial result."""
    agent = getattr(result, "agent_result", None)
    timing = getattr(result, "agent_execution", None)
    start = parse_ts(str(getattr(timing, "started_at", "") or "")) if timing else None
    end = parse_ts(str(getattr(timing, "finished_at", "") or "")) if timing else None
    seconds = (end - start).total_seconds() if start and end else None
    n_in = getattr(agent, "n_input_tokens", None) if agent else None
    n_out = getattr(agent, "n_output_tokens", None) if agent else None
    if not n_in and not n_out:
        # No counts, or zeros: a run cut off before the harness reported its usage (Goose prints
        # it only at the end) reads as 0. Either way the caller estimates, never prices it at $0.
        return None, seconds
    when = start + timedelta(seconds=seconds / 2) if start and seconds else start
    priced = prices.price(
        model, when, n_in or 0, getattr(agent, "n_cache_tokens", None) or 0, n_out or 0
    )
    return (None if priced is None else priced[0]), seconds


class SpendGate(BaseJobPlugin):
    def __init__(
        self,
        ledger: str,
        job_cap_usd: float = 40.0,
        total_cap_usd: float = 60.0,
        cap_file: str | None = None,
        prices: str | None = None,
        poll_sec: float = 60.0,
        fallback_usd_per_agent_sec: float = 0.0005,
        balance_key_env: str | None = None,
        balance_reserve_usd: float = 5.0,
        balance_every_sec: float = 120.0,
        balance_hold_file: str | None = None,
        **kwargs: Any,
    ):
        super().__init__(**kwargs)
        self.ledger = Path(ledger)
        self.job_cap = float(job_cap_usd)
        self.total_cap_default = float(total_cap_usd)
        self._cap = self.total_cap_default
        self._cap_unreadable = False
        self.cap_file = Path(cap_file) if cap_file else None
        self.prices = PriceBook.load(Path(prices) if prices else DEFAULT_PRICES)
        self.poll_sec = float(poll_sec)
        self.fallback_rate = float(fallback_usd_per_agent_sec)
        self.job = ""
        self.model: str | None = None
        self._log_path: Path | None = None
        self._stopping = False
        self._paused_reported = False
        self.balance_key_env = balance_key_env or None
        self.balance_reserve = float(balance_reserve_usd)
        self.balance_every_sec = float(balance_every_sec)
        self.balance_hold_file = Path(balance_hold_file) if balance_hold_file else None
        self._balance: dict[str, Any] | None = None
        self._balance_at = 0.0
        self._balance_paused = False

    # ----------------------------------------------------------------------------------- helpers

    def total_cap(self) -> float:
        if not self.cap_file or not self.cap_file.is_file():
            self._cap = self.total_cap_default
            return self._cap
        try:
            cap = float(json.loads(self.cap_file.read_text())["total_cap_usd"])
            if not math.isfinite(cap):
                raise ValueError("not a finite number")
        except (OSError, ValueError, KeyError, TypeError) as error:
            if not self._cap_unreadable:
                self._cap_unreadable = True
                self._log({"event": "cap_file_unreadable", "error": repr(error), "cap": self._cap})
                self._say(f'{self.cap_file} can\'t be read, so the cap stays ${self._cap:.2f}; '
                          'write {"total_cap_usd": N} there')
            return self._cap
        self._cap_unreadable = False
        self._cap = cap
        return cap

    def _log(self, record: dict[str, Any]) -> None:
        if self._log_path is not None:
            with self._log_path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps({"at": _now(), **record}) + "\n")

    def _say(self, text: str) -> None:
        print(f"[spend-gate] {text}", file=sys.stderr, flush=True)

    def _totals(self) -> tuple[float, float]:
        with FileLock(str(self.ledger) + ".lock"):
            return ledger_totals(read_ledger(self.ledger), self.job)

    # ----------------------------------------------------------------------------------- hooks

    async def on_job_start(self, job: "Job") -> None:
        self.job = Path(job.job_dir).name
        self.model = getattr(job.config.agents[0], "model_name", None) if job.config.agents else None
        self.ledger.parent.mkdir(parents=True, exist_ok=True)
        self._log_path = Path(job.job_dir) / "spend-gate.jsonl"
        Path(job.job_dir).mkdir(parents=True, exist_ok=True)
        job_total, total = self._totals()
        self._log({"event": "armed", "ledger": str(self.ledger), "job_cap_usd": self.job_cap,
                   "total_cap_usd": self.total_cap(), "total_so_far": round(total, 4)})
        job.on_trial_started(self._hold_while_over_cap)
        job.on_trial_ended(self._account)

    async def _hold_while_over_cap(self, event: "TrialHookEvent") -> None:
        while True:
            _, total = await asyncio.to_thread(self._totals)
            cap = self.total_cap()
            if total <= cap:
                if self._paused_reported:
                    self._paused_reported = False
                    self._log({"event": "resumed", "total": round(total, 4), "cap": cap})
                    self._say(f"resumed: ${total:.2f} spent, cap now ${cap:.2f}")
                break
            if not self._paused_reported:
                self._paused_reported = True
                self._log({"event": "paused", "total": round(total, 4), "cap": cap})
                self._say(f"PAUSED: ${total:.2f} spent passes the ${cap:.2f} cap; raise it in "
                          f"{self.cap_file} to resume")
            await asyncio.sleep(self.poll_sec)
        await self._hold_while_balance_low()

    def _balance_low(self, b: dict[str, Any]) -> bool:
        """A definite no: the key refused, or the account not available or under the reserve."""
        if b.get("status") in (401, 402, 403):
            return True
        if b.get("status") != 200:
            return False
        return b.get("is_available") is not True or (b.get("usd") is not None and b["usd"] < self.balance_reserve)

    def _write_hold(self, b: dict[str, Any] | None) -> None:
        if self.balance_hold_file is None:
            return
        if b is not None:
            self.balance_hold_file.parent.mkdir(parents=True, exist_ok=True)
            self.balance_hold_file.write_text(json.dumps({"job": self.job, "at": _now(), "where": "before a trial",
                                                          "balance": balance.describe(b),
                                                          "reserve_usd": self.balance_reserve}) + "\n")
            return
        try:
            if json.loads(self.balance_hold_file.read_text()).get("job") == self.job:
                self.balance_hold_file.unlink()
        except (OSError, ValueError):
            pass

    async def _hold_while_balance_low(self) -> None:
        key = os.environ.get(self.balance_key_env, "") if self.balance_key_env else ""
        if not key:
            return
        while True:
            now = time.monotonic()
            if self._balance is None or self._balance_paused or now - self._balance_at >= self.balance_every_sec:
                self._balance = await asyncio.to_thread(balance.fetch, key)
                self._balance_at = now
            b = self._balance
            if not self._balance_low(b):
                if self._balance_paused:
                    self._balance_paused = False
                    self._log({"event": "balance-resumed", "balance": balance.describe(b)})
                    self._say(f"resumed: the model provider's balance is back ({balance.describe(b)})")
                    self._write_hold(None)
                return
            if not self._balance_paused:
                self._balance_paused = True
                self._log({"event": "balance-paused", "balance": balance.describe(b), "reserve_usd": self.balance_reserve})
                self._say(f"PAUSED: no new trials, the model provider's balance is too low ({balance.describe(b)}; "
                          f"reserve ${self.balance_reserve:.2f}); top the account up to resume")
                self._write_hold(b)
            await asyncio.sleep(self.poll_sec)

    async def _account(self, event: "TrialHookEvent") -> None:
        cost, seconds = price_trial(event.result, self.model, self.prices)
        estimated = cost is None
        if estimated:
            # The job's measured rate: priced trials and the corrections to them (invbench.ledger),
            # not estimates or corrections of estimates.
            job_entries = [e for e in read_ledger(self.ledger) if e.get("job") == self.job
                           and not e.get("estimated") and not e.get("corrects_estimate")]
            spent = sum(float(e.get("cost_usd") or 0) for e in job_entries)
            secs = sum(float(e.get("agent_sec") or 0) for e in job_entries)
            rate = spent / secs if secs > 0 else self.fallback_rate
            cost = rate * (seconds or 0)
        entry = {"at": _now(), "job": self.job, "trial": event.trial_name,
                 "cost_usd": round(cost, 6), "agent_sec": seconds, "estimated": estimated}
        with FileLock(str(self.ledger) + ".lock"):
            with self.ledger.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(entry) + "\n")
            job_total, total = ledger_totals(read_ledger(self.ledger), self.job)
        self._log({"event": "trial", **entry, "job_total": round(job_total, 4), "total": round(total, 4)})
        if job_total > self.job_cap and not self._stopping:
            self._stopping = True
            self._log({"event": "stop", "job_total": round(job_total, 4), "job_cap": self.job_cap})
            self._say(f"STOP: this harness has spent ${job_total:.2f}, over its ${self.job_cap:.2f} cap")
            os.kill(os.getpid(), signal.SIGTERM)

    async def on_job_end(self, job_result: "JobResult") -> None:
        job_total, total = self._totals()
        self._log({"event": "job-end", "job_total": round(job_total, 4), "total": round(total, 4)})
