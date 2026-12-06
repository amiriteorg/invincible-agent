"""Harness installs with their GitHub downloads taken from the rig's install cache.

Mixed in before the Harbor agent class by the adapters whose installer fetches from GitHub
(OpenCode and Invincible-agent through nvm, Goose through its download script). It does nothing
unless the run turned the cache on (``INVBENCH_INSTALL_CACHE=1 bench/run.sh``, which sets
``INVBENCH_INSTALL_CACHE_DIR``). Then, for each trial:

1. the adapter's groups of files (``install_cache_groups``) are checked against their pinned
   SHA-256s in bench/install-cache.json;
2. they are copied into the container under ``/installed-agent/invbench-install-cache`` with the
   stand-in curl (``invbench.install_cache.shim_script``);
3. the harness's install runs as usual, except that the commands that fetched the installer from
   GitHub now read the cached copy and run it with the stand-in curl first on its PATH. Any other
   GitHub URL left in an install command fails the install instead of being fetched;
4. the copies are deleted (also when the install fails).

The mixin's ``install`` wraps the Harbor class's. An adapter with its own ``install`` (Invincible-
agent) wraps its body in ``async with self.cache_staged(environment):`` instead.

The trial's metadata says which groups came from the cache. See invbench.install_cache.
"""

from __future__ import annotations

import asyncio
import shlex
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, AsyncIterator

from harbor.agents.installed.node_install import NVM_VERSION
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

from invbench import install_cache
from invbench.agents._common import upload_text

REMOTE_ROOT = install_cache.REMOTE_ROOT
NVM_GROUP = f"nvm/{NVM_VERSION}"


class CachedInstallMixin:
    """Put before the Harbor agent class: ``class X(CachedInstallMixin, HarborAgent)``."""

    def install_cache_groups(self) -> list[str]:
        """The lock groups this harness's install needs, e.g. ``["nvm/v0.40.2"]``."""
        raise NotImplementedError

    def _rewrite_install_command(self, command: str) -> tuple[str, int]:
        """Point this harness's GitHub fetches at the cache; returns (command, replacements)."""
        raise NotImplementedError

    # -------------------------------------------------------------------------------- install

    async def install(self, environment: BaseEnvironment) -> None:
        """The Harbor class's install, inside ``cache_staged``. An adapter that defines its own
        ``install`` shadows this one and must use ``cache_staged`` itself."""
        async with self.cache_staged(environment):
            await super().install(environment)  # type: ignore[misc]

    @asynccontextmanager
    async def cache_staged(self, environment: BaseEnvironment) -> AsyncIterator[None]:
        """With the cache on: stage the files, route install commands through them, clean up."""
        cache_dir = install_cache.enabled_dir()
        if cache_dir is None:
            yield
            return
        groups = self.install_cache_groups()
        entries = await asyncio.to_thread(install_cache.checked_entries, cache_dir, groups)
        made_parent = await self._stage(environment, cache_dir, entries)
        self._install_cache_on = True
        self._install_cache_rewrites = 0
        try:
            yield
        finally:
            self._install_cache_on = False
            await self._unstage(environment, made_parent)
        self._install_cache_used = {
            "groups": groups,
            "lock_sha256": install_cache.lock_hash(),
            "commands_rewritten": self._install_cache_rewrites,
        }

    async def _stage(
        self, environment: BaseEnvironment, cache_dir: Path, entries: list[install_cache.Entry]
    ) -> bool:
        dirs = sorted({str(Path(REMOTE_ROOT) / Path(e.path).parent) for e in entries})
        result = await environment.exec(
            command=(
                "if [ -d /installed-agent ]; then had=1; else had=0; fi; "
                f"mkdir -p {shlex.join([REMOTE_ROOT + '/bin', *dirs])} && echo \"had=$had\""
            ),
            user="root",
        )
        if result.return_code != 0:
            raise RuntimeError(f"install cache: could not create {REMOTE_ROOT} in the container")
        made_parent = "had=0" in (result.stdout or "")
        for entry in entries:
            await environment.upload_file(cache_dir / entry.path, f"{REMOTE_ROOT}/{entry.path}")
        await upload_text(
            environment,
            install_cache.shim_script(entries, REMOTE_ROOT),
            f"{REMOTE_ROOT}/{install_cache.SHIM_PATH}",
            mode="0755",
        )
        await environment.exec(command=f"chmod -R a+rX {REMOTE_ROOT}", user="root")
        return made_parent

    async def _unstage(self, environment: BaseEnvironment, made_parent: bool) -> None:
        tidy = f"rm -rf {REMOTE_ROOT}"
        if made_parent:
            tidy += "; rmdir /installed-agent 2>/dev/null || true"
        await environment.exec(command=tidy, user="root")

    # -------------------------------------------------------------------------------- commands

    def _through_cache(self, command: str) -> str:
        if not getattr(self, "_install_cache_on", False):
            return command
        command, count = self._rewrite_install_command(command)
        self._install_cache_rewrites += count
        left = install_cache.github_urls(command)
        if left:
            raise RuntimeError(
                "install cache is on, but this install command would still fetch from GitHub: "
                + ", ".join(left)
                + " (Harbor's install changed? update invbench/install_cache.py)"
            )
        return command

    async def exec_as_agent(
        self,
        environment: BaseEnvironment,
        command: str,
        env: dict[str, str] | None = None,
        cwd: str | None = None,
        timeout_sec: int | None = None,
    ) -> Any:
        return await super().exec_as_agent(  # type: ignore[misc]
            environment, self._through_cache(command), env=env, cwd=cwd, timeout_sec=timeout_sec
        )

    async def exec_as_root(
        self,
        environment: BaseEnvironment,
        command: str,
        env: dict[str, str] | None = None,
        cwd: str | None = None,
        timeout_sec: int | None = None,
    ) -> Any:
        return await super().exec_as_root(  # type: ignore[misc]
            environment, self._through_cache(command), env=env, cwd=cwd, timeout_sec=timeout_sec
        )

    # -------------------------------------------------------------------------------- record

    def record_install_cache(self, context: AgentContext) -> None:
        """Add the install-cache record to the trial's agent metadata (call after super())."""
        used = getattr(self, "_install_cache_used", None)
        if used:
            context.metadata = {**(context.metadata or {}), "install_cache": used}


class NvmFromCache(CachedInstallMixin):
    """For adapters that install Node through Harbor's ``nvm_node_install_snippet``."""

    def install_cache_groups(self) -> list[str]:
        return [NVM_GROUP]

    def _rewrite_install_command(self, command: str) -> tuple[str, int]:
        return install_cache.rewrite_nvm(command, NVM_VERSION, REMOTE_ROOT)
