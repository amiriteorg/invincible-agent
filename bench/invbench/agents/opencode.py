"""Harbor's OpenCode 2 adapter, with reasoning tokens counted as output tokens.

OpenCode reports each step's tokens as ``input``, ``output``, ``reasoning`` and ``cache``.
Harbor 0.28.0's adapter totals ``output`` but not ``reasoning``, and providers bill reasoning as
output (DeepSeek does; OpenCode's own cost figure includes it). On a fix-git smoke run that left
2,244 of 4,016 output tokens uncounted. This subclass changes that sum, and, when the run turns
the rig's install cache on, takes nvm from the cache instead of GitHub
(invbench.agents.cached_install). OpenCode itself, its flags and its prompt are Harbor's
``opencode-v2`` unchanged.
"""

from __future__ import annotations

from typing import override

from harbor.agents.installed.opencode_v2 import OpenCodeV2
from harbor.models.agent.context import AgentContext

from invbench.agents.cached_install import NvmFromCache
from invbench.usage import iter_json_lines


def reasoning_tokens(events) -> int:
    total = 0
    for event in events:
        if event.get("type") != "step_finish":
            continue
        tokens = (event.get("part") or {}).get("tokens") or {}
        try:
            total += int(tokens.get("reasoning") or 0)
        except (TypeError, ValueError):
            continue
    return total


class OpenCode(NvmFromCache, OpenCodeV2):
    """``opencode-v2`` with output tokens = OpenCode's output + reasoning tokens."""

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        super().populate_context_post_run(context)
        self.record_install_cache(context)
        extra = reasoning_tokens(iter_json_lines(self.logs_dir / "opencode-v2.txt"))
        if extra and context.n_output_tokens is not None:
            context.n_output_tokens += extra
            if context.model_usage and len(context.model_usage) == 1:
                next(iter(context.model_usage.values())).n_output_tokens += extra
