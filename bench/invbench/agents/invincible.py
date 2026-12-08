"""Harbor adapter for Invincible-agent, written against its headless CLI contract.

The contract (kept in bench/README.md, "Invincible-agent CLI contract"):

    invincible-agent -p "<task>" --model <id> --provider openai|anthropic \
        --base-url <url> --api-key-env <ENV_NAME> --json

exits 0 when the agent believes the task is done; installed from the repository with npm on
Node >= 22. ``bench/run.sh invincible-agent ...`` builds an npm tarball of the requested git ref
once (``npm pack`` in a node:22 container) and passes it here as ``package``; each task container
gets Node 22 (nvm) and ``npm install -g`` of that tarball. With the rig's install cache on, nvm
comes from the cache instead of GitHub (invbench.agents.cached_install).

Two choices beyond the bare contract, both supported by the CLI:
- the task goes in on stdin (``-p -``): the CLI parses arguments with Node's strict
  ``util.parseArgs``, which rejects a ``-p`` value that starts with ``-``, and Terminal-Bench's
  pytorch-model-recovery instruction does;
- ``--allow-outside``: headless runs otherwise keep the file tools inside the working directory,
  while every other harness here runs with full permissions in the throwaway task container, and
  many tasks write outside ``/app``;
- ``--timeout``: Harbor's agent limit for the trial less ``timeout_margin_sec`` (default 60), so
  the agent knows its time budget (recorded in the trial's ``agent_result.metadata``).

``--json`` output goes to ``/logs/agent/invincible-agent.jsonl`` and ``--transcript`` writes the
full run to ``invincible-agent.transcript.jsonl`` beside it. Token usage comes from the
``final`` line (cumulative), or, when the run was cut off before it, from the per-call ``usage``
lines summed.

Each trial records where its model requests went, in ``agent_result.metadata.model_route``: host,
endpoint and model (invbench.model_route). Through the metering proxy, bench/run.sh gives the run's
route in ``INVBENCH_MODEL_ROUTE``. A trial whose endpoint differs from that route fails before the
agent starts.
"""

from __future__ import annotations

import json
import os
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
    iter_json_lines,
    model_connection_spec,
    resolve_endpoint,
    upload_text,
)
from invbench.agents.cached_install import NvmFromCache
from invbench.model_route import trial_record
from invbench.timeouts import trial_agent_timeout_sec
from invbench.usage import usage_from_events

NODE_MAJOR = 22
OUTPUT = "invincible-agent.jsonl"
TRANSCRIPT = "invincible-agent.transcript.jsonl"  # the full run, for failure analysis
REMOTE_PACKAGE = "/installed-agent/invincible-agent.tgz"


class InvincibleAgent(NvmFromCache, BaseInstalledAgent):
    """Invincible-agent's ``-p`` headless mode."""

    capabilities = AgentCapabilities(base_url=True)
    MODEL_CONNECTION = model_connection_spec(anthropic=True)

    def __init__(
        self,
        *args: Any,
        package: str | None = None,
        source_commit: str | None = None,
        allow_outside: bool | str = True,
        timeout_margin_sec: float | str = 60,
        **kwargs: Any,
    ) -> None:
        super().__init__(*args, **kwargs)
        self._package = Path(package) if package else None
        self._source_commit = source_commit
        self._allow_outside = str(allow_outside).lower() not in ("false", "0", "no")
        self._timeout_margin = float(timeout_margin_sec)
        self._timeout_passed: int | None = None
        self._model_route: dict[str, Any] | None = None

    def _agent_timeout(self) -> int | None:
        """Harbor's limit for this trial minus the margin, for --timeout (None if unknown)."""
        tasks_dir = Path(os.environ.get("HOME", "/root")) / ".cache" / "harbor" / "tasks"
        limit = trial_agent_timeout_sec(self.logs_dir.parent, tasks_dir)
        if limit is None:
            return None
        return max(30, int(limit - self._timeout_margin))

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
        async with self.cache_staged(environment):   # nvm from the install cache, when on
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
        # Where this trial's requests go; through the metering proxy it must be the run's route.
        route = os.environ.get("INVBENCH_MODEL_ROUTE")
        self._model_route = trial_record(
            endpoint.base_url, endpoint.model_id, endpoint.api_format.value, json.loads(route) if route else None
        )
        await upload_text(environment, instruction, INSTRUCTION_PATH, mode="0644")
        logs = self.environment_logs_dir.as_posix()
        outside = "--allow-outside " if self._allow_outside else ""
        # Tell the agent its time limit (Harbor's, less a margin) so it can pace itself.
        self._timeout_passed = self._agent_timeout()
        timeout = f"--timeout {self._timeout_passed} " if self._timeout_passed else ""
        await self.exec_as_agent(
            environment,
            command=(
                ". ~/.nvm/nvm.sh >/dev/null 2>&1; "
                f"invincible-agent -p - --model {shlex.quote(endpoint.model_id)} "
                f"--provider {provider} --base-url {shlex.quote(endpoint.base_url)} "
                f"--api-key-env {KEY_ENV} {outside}{timeout}--json "
                f"--transcript {logs}/{TRANSCRIPT} "
                f"< {INSTRUCTION_PATH} > {logs}/{OUTPUT} 2> {logs}/invincible-agent.stderr.txt; "
                f"status=$?; rm -f {INSTRUCTION_PATH}; exit $status"
            ),
            env={KEY_ENV: endpoint.api_key},
        )

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        context.metadata = {
            **(context.metadata or {}),
            "timeout_sec_passed": self._timeout_passed,
            "timeout_margin_sec": self._timeout_margin,
            "allow_outside": self._allow_outside,
            "model_route": self._model_route,
        }
        self.record_install_cache(context)
        total, cost = usage_from_events(list(iter_json_lines(self.logs_dir / OUTPUT)))
        if total.seen:
            context.n_input_tokens = total.input
            context.n_cache_tokens = total.cache_read
            context.n_output_tokens = total.output
        if cost is not None:
            context.cost_usd = cost
