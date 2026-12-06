"""Harbor's OpenCode 2 adapter, with reasoning tokens counted as output tokens.

OpenCode reports each step's tokens as ``input``, ``output``, ``reasoning`` and ``cache``.
Harbor 0.28.0's adapter totals ``output`` but not ``reasoning``, and providers bill reasoning as
output (DeepSeek does; OpenCode's own cost figure includes it). On a fix-git smoke run that left
2,244 of 4,016 output tokens uncounted. This subclass changes that sum, and, when the run turns
the rig's install cache on, takes nvm from the cache instead of GitHub
(invbench.agents.cached_install). OpenCode itself, its flags and its prompt are Harbor's
``opencode-v2`` unchanged.

With ``INVBENCH_NONINTERACTIVE=1`` (bench/run.sh records it) this adds OpenCode's documented
settings so that nothing in a headless run waits for an answer (https://opencode.ai/docs/permissions/,
https://opencode.ai/docs/websearch/): every permission allowed, the ``question`` tool denied (which
also takes it out of the tools the model is offered), and ``"websearch": false``. OpenCode's web
search needs a search provider account; without one, its first search asks the user to choose a
provider, a headless run cancels that, and OpenCode exits 1 at the end ("Cancelled a request for
input this run cannot answer: Web Search"). Web fetch stays on. Harbor already runs it with ``--auto``.
"""

from __future__ import annotations

import os
from typing import Any, override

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


# Later rules win: allow everything, then deny the one tool that can only ask the user.
NONINTERACTIVE_PERMISSIONS = [
    {"action": "*", "resource": "*", "effect": "allow"},
    {"action": "question", "resource": "*", "effect": "deny"},
]


class OpenCode(NvmFromCache, OpenCodeV2):
    """``opencode-v2`` with output tokens = OpenCode's output + reasoning tokens."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        # A host setting rather than an --ak option: Harbor checks --ak against opencode-v2's schema.
        self._noninteractive = os.environ.get("INVBENCH_NONINTERACTIVE", "") == "1"

    @override
    def _native_config(self) -> dict[str, Any]:
        config = super()._native_config()
        if self._noninteractive:
            config["websearch"] = False
            config["permissions"] = [*(config.get("permissions") or []), *NONINTERACTIVE_PERMISSIONS]
        return config

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        super().populate_context_post_run(context)
        self.record_install_cache(context)
        if self._noninteractive:
            context.metadata = {
                **(context.metadata or {}),
                "noninteractive": {"websearch": False, "permissions": NONINTERACTIVE_PERMISSIONS},
            }
        extra = reasoning_tokens(iter_json_lines(self.logs_dir / "opencode-v2.txt"))
        if extra and context.n_output_tokens is not None:
            context.n_output_tokens += extra
            if context.model_usage and len(context.model_usage) == 1:
                next(iter(context.model_usage.values())).n_output_tokens += extra
