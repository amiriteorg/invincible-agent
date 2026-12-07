"""Harbor's Goose adapter, with the CLI taken from the rig's install cache when the run asks.

Harbor installs Goose with ``curl -fsSL https://github.com/block/goose/releases/download/<version>/
download_cli.sh | bash``, so every trial downloads the script and a ~57 MB release tarball from
GitHub. With ``INVBENCH_INSTALL_CACHE=1`` this subclass runs the same script from the rig's cache
with a stand-in curl that serves the cached tarball (invbench.agents.cached_install), and sets
``GOOSE_VERSION`` to the pin so the script asks for that release rather than the moving "stable"
tag. Without the cache it is Harbor's ``goose`` unchanged. Goose's config, flags and prompt are
Harbor's in both cases.
"""

from __future__ import annotations

from typing import override

from harbor.agents.installed.goose import Goose as HarborGoose
from harbor.models.agent.context import AgentContext

from invbench import install_cache
from invbench.agents.cached_install import REMOTE_ROOT, CachedInstallMixin


class Goose(CachedInstallMixin, HarborGoose):
    """Harbor's ``goose`` agent; its CLI comes from the rig's install cache when that is on."""

    def install_cache_groups(self) -> list[str]:
        if not self._version:
            raise RuntimeError("install cache: pin Goose's version (--ak version=vX.Y.Z)")
        return [f"goose/{self._version}"]

    def _rewrite_install_command(self, command: str) -> tuple[str, int]:
        return install_cache.rewrite_goose(command, str(self._version), REMOTE_ROOT)

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        super().populate_context_post_run(context)
        self.record_install_cache(context)
