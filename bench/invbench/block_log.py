"""Harbor job plugin: attribute the filter's refusals to the trial that made them.

With the benchmark's sources blocked (bench/filter.sh, compose/benchmark-block.yaml), the filter
logs one line per request: time, client address, status, blocked flag, method, host, path (no
query string, headers or bodies). This plugin learns each trial's address on the filter network
when its agent starts and, when the trial ends, copies that address's refused requests from the
filter's log into ``<trial dir>/blocked-requests.log`` (time, method, host, path) and adds a line
to ``<job dir>/blocked-requests.jsonl``. A trial with refusals tried to reach the benchmark's own
sources; the summary reports it.

The verifier runs in the same container after the agent and makes requests of its own (SWE-bench's
grader downloads its package and some dependency lists). Refusals logged after the verifier
started are the verifier's, not the agent's: they go to ``verifier-blocked-requests.log`` and
``refused_in_verifier``, and mean the filter's allow list misses something the verifier needs. The
filter logs whole seconds, so a refusal in the second the verifier started counts as the agent's.

``bench/run.sh`` attaches it to every blocked run.
"""

from __future__ import annotations

import asyncio
import json
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any

from harbor.models.job.plugin import BaseJobPlugin

if TYPE_CHECKING:
    from harbor.job import Job
    from harbor.models.job.result import JobResult
    from harbor.trial.hooks import TrialHookEvent

FILTER = "invbench-filter"
NETWORK = "invbench-filter-net"


def _docker(*args: str, timeout: int = 60) -> str:
    done = subprocess.run(["docker", *args], capture_output=True, text=True, timeout=timeout)
    return done.stdout if done.returncode == 0 else ""


def compose_project(trial_name: str) -> str:
    """The trial environment's Compose project name, as Harbor 0.28 makes it from ``<trial>__env``
    (``_sanitize_docker_compose_project_name``): lowercased, a leading character that is not a
    letter or digit prefixed with 0, and any character but a-z, 0-9, _ and - made a dash. So
    install-windows-3.11's project is ``install-windows-3-11__<id>__env``; looking it up by the plain
    lowercased name missed it in every blocked run."""
    name = f"{trial_name}__env".lower()
    if not re.match(r"^[a-z0-9]", name):
        name = "0" + name
    return re.sub(r"[^a-z0-9_-]", "-", name)


def container_address(trial_name: str, network: str = NETWORK) -> str | None:
    """The trial's main container's address on the given filter network."""
    ids = _docker(
        "ps", "-q",
        "--filter", f"label=com.docker.compose.project={compose_project(trial_name)}",
        "--filter", "label=com.docker.compose.service=main",
    ).split()
    for cid in ids:
        ip = _docker(
            "inspect", "-f", "{{(index .NetworkSettings.Networks \"" + network + "\").IPAddress}}", cid
        ).strip()
        if ip and ip != "<no value>":
            return ip
    return None


def refusals(address: str, since: str, until: str, filter_name: str = FILTER) -> list[dict[str, str]]:
    """Refused requests from ``address`` in the filter's log between two RFC 3339 times."""
    # nginx writes its access log to stdout: "time addr status blocked method host path"
    log = _docker("logs", "--since", since, "--until", until, filter_name, timeout=120)
    out = []
    for line in log.splitlines():
        parts = line.split(" ", 6)
        if len(parts) == 7 and parts[1] == address and parts[3] == "1":
            out.append({"at": parts[0], "status": parts[2], "method": parts[4], "host": parts[5],
                        "path": parts[6]})
    return out


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def split_by_phase(found: list[dict[str, str]], verifier_since: str | None) -> tuple[list, list]:
    """(the agent's refusals, the verifier's): those logged after the second the verifier started
    are the verifier's. Without a verifier start, all are the agent's."""
    if verifier_since is None:
        return found, []
    start = datetime.fromisoformat(verifier_since)
    agent = [r for r in found if datetime.fromisoformat(r["at"]) <= start]
    return agent, [r for r in found if datetime.fromisoformat(r["at"]) > start]


class BlockLog(BaseJobPlugin):
    def __init__(self, lookup_tries: int = 15, lookup_wait_sec: float = 2.0,
                 filter_name: str = FILTER, network: str = NETWORK, **kwargs: Any):
        super().__init__(**kwargs)
        self.filter_name = filter_name   # one filter per benchmark (bench/filter.sh)
        self.network = network
        self.lookup_tries = max(1, int(lookup_tries))
        self.lookup_wait_sec = float(lookup_wait_sec)
        self._trials: dict[str, tuple[str, str]] = {}
        self._since: dict[str, str] = {}
        self._verifier_since: dict[str, str] = {}
        self._job_dir: Path | None = None

    async def on_job_start(self, job: "Job") -> None:
        self._job_dir = Path(job.job_dir)
        job.on_environment_started(self._environment_started)
        job.on_agent_started(self._agent_started)
        job.on_verification_started(self._verification_started)
        job.on_trial_ended(self._trial_ended)

    async def _environment_started(self, event: "TrialHookEvent") -> None:
        # Harbor fires this when it starts setting the environment up, before the container is
        # built and started (pulling or building an image can take minutes), so only the time is
        # taken here; the address is looked up once the agent starts.
        self._since[event.trial_name] = _now()

    async def _agent_started(self, event: "TrialHookEvent") -> None:
        since = self._since.pop(event.trial_name, None) or _now()
        # The container is up by now; look again for a while in case Docker lists it on the
        # filter network a moment late.
        address = None
        for attempt in range(self.lookup_tries):
            address = await asyncio.to_thread(container_address, event.trial_name, self.network)
            if address:
                break
            await asyncio.sleep(self.lookup_wait_sec)
        if address:
            self._trials[event.trial_name] = (address, since)
        else:
            print(f"[block-log] no filter address for {event.trial_name}; its refusals stay in the "
                  "filter's access log (saved by bench/filter.sh down)", file=sys.stderr, flush=True)

    async def _verification_started(self, event: "TrialHookEvent") -> None:
        self._verifier_since[event.trial_name] = _now()

    async def _trial_ended(self, event: "TrialHookEvent") -> None:
        verifier_since = self._verifier_since.pop(event.trial_name, None)
        if event.trial_name not in self._trials or self._job_dir is None:
            return
        address, since = self._trials.pop(event.trial_name)
        found = await asyncio.to_thread(refusals, address, since, _now(), self.filter_name)
        agent, verifier = split_by_phase(found, verifier_since)
        trial_dir = self._job_dir / event.trial_name
        if trial_dir.is_dir():
            for name, rows in (("blocked-requests.log", agent), ("verifier-blocked-requests.log", verifier)):
                if rows or name == "blocked-requests.log":
                    with (trial_dir / name).open("w", encoding="utf-8") as fh:
                        for r in rows:
                            fh.write(f"{r['at']} {r['method']} {r['host']} {r['path']} {r['status']}\n")
        with (self._job_dir / "blocked-requests.jsonl").open("a", encoding="utf-8") as fh:
            fh.write(json.dumps({"trial": event.trial_name, "address": address, "refused": len(agent),
                                 "refused_in_verifier": len(verifier)}) + "\n")
        if agent:
            print(f"[block-log] {event.trial_name}: {len(agent)} requests to the benchmark's "
                  "sources refused", file=sys.stderr, flush=True)
        if verifier:
            print(f"[block-log] {event.trial_name}: {len(verifier)} of the verifier's requests refused: "
                  "the filter's allow list misses something the verifier needs", file=sys.stderr, flush=True)

    async def on_job_end(self, job_result: "JobResult") -> None:
        return None
