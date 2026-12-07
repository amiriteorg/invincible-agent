"""Harbor job plugin: save each trial's final patch, what the agent changed in the task repository.

For SWE-bench the agent's work is its diff against the repository it was given. Harbor keeps no
copy of it, and the verifier changes the repository before it runs the tests (it resets and
patches the test files), so this plugin takes the diff when the agent's run ends, before the
verifier starts:

- when the agent's run starts, it records the repository's HEAD (``git rev-parse HEAD``) (not at
  Harbor's environment-started hook, which fires before the container is built and started);
- when the agent's run ends, it writes ``<trial dir>/final-patch.diff``: the working tree against
  that HEAD (so commits the agent made count), plus every new untracked file as an addition, and
  adds a line to ``<job dir>/final-patches.jsonl``.

The agent controls the repository, so nothing of it but its objects and files is trusted. Its
config (``core.fsmonitor``, ``diff.external``, filter, diff and textconv drivers, ``include.path``,
``core.pager``), its hooks, and any global or system git config the agent wrote could run a
command or change what a diff prints, which would forge the patch the gold comparison reads. So
``PATCH_SCRIPT`` builds the diff in a fresh git directory under ``/tmp`` that borrows only the
repository's object store (``objects/info/alternates``): its config is empty, no hook exists,
global and system config are not read, attributes from the working tree name drivers that are not
defined (so none runs), and ``--no-ext-diff --no-textconv`` stand as well. It runs as the user
who owns the repository, through ``docker exec`` in the trial's main container, and removes its
temporary directory; it changes nothing the verifier reads. ``bench/run.sh`` attaches the plugin
to SWE-bench runs; ``invbench.swebench.compare`` reads the file.
"""

from __future__ import annotations

import asyncio
import json
import subprocess
import sys
from pathlib import Path
from typing import TYPE_CHECKING, Any

from harbor.models.job.plugin import BaseJobPlugin

from invbench.block_log import compose_project
from invbench.swebench import PATCH_SCRIPT   # Harbor-free, so it is tested without Harbor

if TYPE_CHECKING:
    from harbor.job import Job
    from harbor.models.job.result import JobResult
    from harbor.trial.hooks import TrialHookEvent

MAX_BYTES = 8 * 1024 * 1024
PATCH_FILE = "final-patch.diff"


def _run(args: list[str], timeout: int = 300) -> subprocess.CompletedProcess:
    return subprocess.run(args, capture_output=True, text=True, timeout=timeout, errors="replace")


def main_container(trial_name: str) -> str | None:
    """The trial's main container, by its Compose project as Harbor names it (``compose_project``)."""
    done = _run(["docker", "ps", "-q",
                 "--filter", f"label=com.docker.compose.project={compose_project(trial_name)}",
                 "--filter", "label=com.docker.compose.service=main"], timeout=60)
    ids = done.stdout.split() if done.returncode == 0 else []
    return ids[0] if ids else None


def owner(container: str, repo: str) -> str:
    """``uid:gid`` of the repository directory: the plugin's commands run as that user."""
    done = _run(["docker", "exec", container, "stat", "-c", "%u:%g", repo], timeout=60)
    ids = done.stdout.strip()
    return ids if done.returncode == 0 and ids.replace(":", "").isdigit() else "0:0"


def head(container: str, repo: str) -> str | None:
    """HEAD when the environment starts, before the agent has run (read with the same hardening)."""
    done = _run(["docker", "exec", "--user", owner(container, repo),
                 "-e", "GIT_CONFIG_NOSYSTEM=1", "-e", "GIT_CONFIG_GLOBAL=/dev/null", "-e", "HOME=/nonexistent",
                 container, "git", "-c", "safe.directory=*", "-c", "core.fsmonitor=false", "-C", repo,
                 "rev-parse", "--verify", "HEAD^{commit}"], timeout=60)
    sha = done.stdout.strip()
    return sha if done.returncode == 0 and len(sha) == 40 else None


def final_patch(container: str, repo: str, base: str) -> str:
    done = _run(["docker", "exec", "--user", owner(container, repo), container,
                 "sh", "-c", PATCH_SCRIPT, "final-patch", repo, base])
    if done.returncode != 0:
        raise OSError(f"final patch failed (exit {done.returncode}): {done.stderr.strip()[-300:]}")
    return done.stdout


class FinalPatch(BaseJobPlugin):
    def __init__(self, repo_dir: str = "/testbed", lookup_tries: int = 15,
                 lookup_wait_sec: float = 2.0, **kwargs: Any):
        super().__init__(**kwargs)
        self.repo_dir = repo_dir
        self.lookup_tries = max(1, int(lookup_tries))
        self.lookup_wait_sec = float(lookup_wait_sec)
        self._heads: dict[str, tuple[str, str]] = {}
        self._done: set[str] = set()
        self._job_dir: Path | None = None

    async def on_job_start(self, job: "Job") -> None:
        self._job_dir = Path(job.job_dir)
        job.on_agent_started(self._agent_started)
        job.on_agent_ended(self._agent_ended)
        job.on_verification_started(self._agent_ended)   # whichever comes first; once per trial

    async def _agent_started(self, event: "TrialHookEvent") -> None:
        for _ in range(self.lookup_tries):
            container = await asyncio.to_thread(main_container, event.trial_name)
            if container:
                sha = await asyncio.to_thread(head, container, self.repo_dir)
                if sha:
                    self._heads[event.trial_name] = (container, sha)
                    return
            await asyncio.sleep(self.lookup_wait_sec)
        print(f"[final-patch] no repository at {self.repo_dir} in {event.trial_name}; no patch saved",
              file=sys.stderr, flush=True)

    async def _agent_ended(self, event: "TrialHookEvent") -> None:
        name = event.trial_name
        if name in self._done or name not in self._heads or self._job_dir is None:
            return
        self._done.add(name)
        container, base = self._heads.pop(name)
        try:
            patch = await asyncio.to_thread(final_patch, container, self.repo_dir, base)
        except (subprocess.SubprocessError, OSError) as exc:
            print(f"[final-patch] {name}: {exc}", file=sys.stderr, flush=True)
            return
        truncated = len(patch.encode("utf-8", "replace")) > MAX_BYTES
        if truncated:
            patch = patch.encode("utf-8", "replace")[:MAX_BYTES].decode("utf-8", "ignore")
        trial_dir = self._job_dir / name
        if trial_dir.is_dir():
            (trial_dir / PATCH_FILE).write_text(patch, encoding="utf-8")
        files = sorted({line.split(" b/", 1)[-1] for line in patch.splitlines() if line.startswith("diff --git ")})
        with (self._job_dir / "final-patches.jsonl").open("a", encoding="utf-8") as fh:
            fh.write(json.dumps({"trial": name, "head": base, "files": files,
                                 "bytes": len(patch), "truncated": truncated}) + "\n")

    async def on_job_end(self, job_result: "JobResult") -> None:
        return None
