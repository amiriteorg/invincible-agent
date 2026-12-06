"""Harbor job plugin: save each trial's final patch, what the agent changed in the task repository.

For SWE-bench the agent's work is its diff against the repository it was given. Harbor keeps no
copy of it, and the verifier changes the repository before it runs the tests (it resets and
patches the test files), so this plugin takes the diff when the agent's run ends, before the
verifier starts:

- when the environment starts, it records the repository's HEAD (``git rev-parse HEAD``);
- when the agent's run ends, it writes ``<trial dir>/final-patch.diff``: ``git diff`` of the
  working tree against that HEAD (so commits the agent made count), plus every new untracked file
  as an addition, and adds a line to ``<job dir>/final-patches.jsonl``.

Read only: it runs ``git diff``, ``git ls-files`` and ``git diff --no-index`` through ``docker
exec`` in the trial's main container and writes nothing there. ``bench/run.sh`` attaches it to
SWE-bench runs; ``invbench.swebench.compare`` reads the file.
"""

from __future__ import annotations

import asyncio
import json
import shlex
import subprocess
import sys
from pathlib import Path
from typing import TYPE_CHECKING, Any

from harbor.models.job.plugin import BaseJobPlugin

if TYPE_CHECKING:
    from harbor.job import Job
    from harbor.models.job.result import JobResult
    from harbor.trial.hooks import TrialHookEvent

MAX_BYTES = 8 * 1024 * 1024
PATCH_FILE = "final-patch.diff"

# Untracked files the agent added, each as a diff from /dev/null (exit 1 means "differs").
UNTRACKED = (
    "cd {repo} && git -c safe.directory='*' ls-files --others --exclude-standard -z "
    "| xargs -0 -r -n 1 sh -c 'git -c safe.directory=\"*\" diff --no-index --binary -- /dev/null \"$0\"; true'"
)


def _run(args: list[str], timeout: int = 300) -> subprocess.CompletedProcess:
    return subprocess.run(args, capture_output=True, text=True, timeout=timeout, errors="replace")


def main_container(trial_name: str) -> str | None:
    """The trial's main container (Harbor names the compose project ``<trial, lowercased>__env``)."""
    done = _run(["docker", "ps", "-q",
                 "--filter", f"label=com.docker.compose.project={trial_name.lower()}__env",
                 "--filter", "label=com.docker.compose.service=main"], timeout=60)
    ids = done.stdout.split() if done.returncode == 0 else []
    return ids[0] if ids else None


def head(container: str, repo: str) -> str | None:
    done = _run(["docker", "exec", container, "git", "-c", "safe.directory=*", "-C", repo,
                 "rev-parse", "HEAD"], timeout=60)
    sha = done.stdout.strip()
    return sha if done.returncode == 0 and len(sha) == 40 else None


def final_patch(container: str, repo: str, base: str) -> str:
    tracked = _run(["docker", "exec", container, "git", "-c", "safe.directory=*", "-C", repo,
                    "diff", "--binary", base])
    added = _run(["docker", "exec", container, "sh", "-c", UNTRACKED.format(repo=shlex.quote(repo))])
    return (tracked.stdout if tracked.returncode == 0 else "") + added.stdout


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
        job.on_environment_started(self._environment_started)
        job.on_agent_ended(self._agent_ended)
        job.on_verification_started(self._agent_ended)   # whichever comes first; once per trial

    async def _environment_started(self, event: "TrialHookEvent") -> None:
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
