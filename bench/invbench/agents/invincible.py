"""Harbor adapter for Invincible-agent, written against its headless CLI contract.

The contract (kept in bench/README.md, "Invincible-agent CLI contract"):

    invincible-agent -p "<task>" --model <id> --provider openai|anthropic \
        --base-url <url> --api-key-env <ENV_NAME> --json

exits 0 when the agent believes the task is done; installed from the repository with npm on
Node >= 22. ``bench/run.sh invincible-agent ...`` builds an npm tarball of the requested git ref
once (``npm pack`` in a node:22 container) and passes it here as ``package``; each task container
gets Node 22 (nvm) and ``npm install -g`` of that tarball. ``--json`` output goes to
``/logs/agent/invincible-agent.jsonl``; token usage is read from it if present (see the README
for the shapes the rig understands).
"""

from __future__ import annotations

import shlex
from pathlib import Path
from typing import Any, override

from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.agents.installed.node_install import nvm_node_install_snippet
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext
from harbor.models.model_api_format import ModelApiFormat

from invbench.agents._common import (
    INSTRUCTION_PATH,
    KEY_ENV,
    Usage,
    find_usage_blocks,
    iter_json_lines,
    model_connection_spec,
    resolve_endpoint,
    upload_text,
    usage_from_dict,
)

NODE_MAJOR = 22
OUTPUT = "invincible-agent.jsonl"
REMOTE_PACKAGE = "/installed-agent/invincible-agent.tgz"


class InvincibleAgent(BaseInstalledAgent):
    """Invincible-agent's ``-p`` headless mode."""

    capabilities = AgentCapabilities(base_url=True)
    MODEL_CONNECTION = model_connection_spec(anthropic=True)

    def __init__(
        self,
        *args: Any,
        package: str | None = None,
        source_commit: str | None = None,
        **kwargs: Any,
    ) -> None:
        super().__init__(*args, **kwargs)
        self._package = Path(package) if package else None
        self._source_commit = source_commit

    @staticmethod
    @override
    def name() -> str:
        return "invincible-agent"

    @override
    def get_version_command(self) -> str | None:
        return ". ~/.nvm/nvm.sh >/dev/null 2>&1; invincible-agent --version"

    @override
    def parse_version(self, stdout: str) -> str:
        version = stdout.strip().splitlines()[-1] if stdout.strip() else "unknown"
        if self._source_commit:
            version = f"{version} (git {self._source_commit[:12]})"
        return version

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        if self._package is None or not self._package.is_file():
            raise RuntimeError(
                "invincible-agent needs --ak package=<npm tarball>; bench/run.sh builds it "
                "from --agent-ref"
            )
        await self.ensure_system_dependencies(environment, ("curl", "ca_certificates", "git"))
        await environment.upload_file(self._package, REMOTE_PACKAGE)
        await self.exec_as_root(environment, command=f"chmod a+r {REMOTE_PACKAGE}")
        await self.exec_as_agent(
            environment,
            command=(
                "set -euo pipefail; "
                f"{nvm_node_install_snippet(NODE_MAJOR)} && "
                f"npm install -g --no-audit --no-fund {REMOTE_PACKAGE} && "
                "invincible-agent --version"
            ),
        )

    @override
    @with_prompt_template
    async def run(
        self, instruction: str, environment: BaseEnvironment, context: AgentContext
    ) -> None:
        endpoint = resolve_endpoint(self.model_connection, self.model_name)
        provider = (
            "anthropic" if endpoint.api_format == ModelApiFormat.ANTHROPIC_MESSAGES else "openai"
        )
        await upload_text(environment, instruction, INSTRUCTION_PATH, mode="0644")
        logs = self.environment_logs_dir.as_posix()
        await self.exec_as_agent(
            environment,
            command=(
                ". ~/.nvm/nvm.sh >/dev/null 2>&1; "
                f'prompt="$(cat {INSTRUCTION_PATH})"; rm -f {INSTRUCTION_PATH}; '
                f'invincible-agent -p "$prompt" --model {shlex.quote(endpoint.model_id)} '
                f"--provider {provider} --base-url {shlex.quote(endpoint.base_url)} "
                f"--api-key-env {KEY_ENV} --json "
                f"> {logs}/{OUTPUT} 2> {logs}/invincible-agent.stderr.txt"
            ),
            env={KEY_ENV: endpoint.api_key},
        )

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        events = list(iter_json_lines(self.logs_dir / OUTPUT))
        total = Usage()
        # A final record with cumulative usage wins (e.g. {"type": "result", "usage": {...}});
        # otherwise per-request usage blocks are summed.
        for event in reversed(events):
            if event.get("type") in ("result", "final", "done") and isinstance(
                event.get("usage"), dict
            ):
                parsed = usage_from_dict(event["usage"])
                if parsed:
                    total = parsed
                break
        if not total.seen:
            for event in events:
                for block in find_usage_blocks(event):
                    parsed = usage_from_dict(block)
                    if parsed:
                        total.add(parsed)
        if total.seen:
            context.n_input_tokens = total.input
            context.n_cache_tokens = total.cache_read
            context.n_output_tokens = total.output
        cost = next(
            (e.get("cost_usd") for e in reversed(events) if isinstance(e.get("cost_usd"), (int, float))),
            None,
        )
        if cost is not None:
            context.cost_usd = float(cost)
