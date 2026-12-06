"""Harbor adapter for DeepSeek Harness (``dsh``), DeepSeek's own agent harness.

DeepSeek publishes it as ``@deepseek-ai/dsh`` (npm) and ``deepseek-harness-sdk`` (PyPI), source at
https://github.com/deepseek-ai/deepseek-harness (MIT, developer preview). Its benchmark guidance
(BENCHMARK.md) is to drive the Python SDK with the ``sdk-minimal`` profile: a persistent bash tool,
image reading, automatic compaction. This adapter follows that:

- install: a pinned ``uv`` makes a Python 3.12 venv under ``/installed-agent`` and installs the
  pinned SDK, which bundles the native ``dsh`` runtime (no Node needed);
- run: ``dsh_driver.py`` runs one task in the container's working directory, with the stock
  ``deepseek-official`` provider reading ``DEEPSEEK_API_KEY``;
- one change to the stock profile, by patch: ``session-log-deepseek`` is disabled. Left on, it
  uploads the session log to DeepSeek inside model requests; benchmark data must not be sent off
  as possible training data, and the upload does not change what the agent does.

Only DeepSeek models: ``sdk-minimal`` mounts just the DeepSeek adapter.
"""

from __future__ import annotations

import shlex
from pathlib import Path
from typing import Any, override

from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

from invbench.agents._common import (
    INSTRUCTION_PATH,
    NEUTRAL_NAMES,
    Usage,
    find_usage_blocks,
    iter_json_lines,
    model_connection_spec,
    resolve_endpoint,
    upload_text,
    usage_from_dict,
)

DEFAULT_VERSION = "0.2.2rc2"
UV_VERSION = "0.13.12"
PYTHON_VERSION = "3.12"
ROOT = "/installed-agent/dsh"
VENV_PY = f"{ROOT}/venv/bin/python"
DRIVER = Path(__file__).with_name("dsh_driver.py")
NO_SESSION_LOG_UPLOAD = """\
# invbench: keep the session log out of DeepSeek API requests; otherwise the stock profile.
- id: session-log-deepseek
  config:
    enabled: false
"""


class DeepSeekHarness(BaseInstalledAgent):
    """DeepSeek Harness via its Python SDK, ``sdk-minimal`` profile."""

    capabilities = AgentCapabilities(base_url=True)
    MODEL_CONNECTION = model_connection_spec(anthropic=False)

    def __init__(self, *args: Any, profile: str = "sdk-minimal", **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._profile = profile

    @staticmethod
    @override
    def name() -> str:
        return "dsh"

    @override
    def get_version_command(self) -> str | None:
        return (
            f"{VENV_PY} -c 'import importlib.metadata as m; "
            "print(m.version(\"deepseek-harness-sdk\"))'"
        )

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        await self.ensure_system_dependencies(environment, ("curl", "ca_certificates", "git"))
        version = self._version or DEFAULT_VERSION
        env = {
            "UV_UNMANAGED_INSTALL": f"{ROOT}/uv",
            "UV_PYTHON_INSTALL_DIR": f"{ROOT}/python",
            "UV_CACHE_DIR": f"{ROOT}/uv-cache",
            "UV_NO_PROGRESS": "1",
        }
        await self.exec_as_root(
            environment,
            command=(
                "set -euo pipefail; "
                f"mkdir -p {ROOT} && "
                f"curl -LsSf https://astral.sh/uv/{UV_VERSION}/install.sh | sh && "
                f"{ROOT}/uv/uv venv --python {PYTHON_VERSION} {ROOT}/venv && "
                f"{ROOT}/uv/uv pip install --python {VENV_PY} "
                f"{shlex.quote('deepseek-harness-sdk==' + version)} && "
                f"rm -rf {ROOT}/uv-cache && chmod -R a+rX {ROOT}"
            ),
            env=env,
        )

    @override
    async def configure(self, environment: BaseEnvironment) -> None:
        await upload_text(environment, DRIVER.read_text(encoding="utf-8"), f"{ROOT}/driver.py")
        await upload_text(environment, NO_SESSION_LOG_UPLOAD, f"{ROOT}/no-session-log.patch.yml")

    @override
    @with_prompt_template
    async def run(
        self, instruction: str, environment: BaseEnvironment, context: AgentContext
    ) -> None:
        connection = self.model_connection
        endpoint = resolve_endpoint(connection, self.model_name)
        env = {"DEEPSEEK_API_KEY": endpoint.api_key}
        if connection.user_supplied_base_url:
            env["DEEPSEEK_BASE_URL"] = endpoint.base_url
        await upload_text(environment, instruction, INSTRUCTION_PATH, mode="0644")
        logs = self.environment_logs_dir.as_posix()
        await self.exec_as_agent(
            environment,
            command=(
                f"{VENV_PY} {ROOT}/driver.py --instruction-file {INSTRUCTION_PATH} "
                f"--model {shlex.quote(endpoint.model_id)} --profile {shlex.quote(self._profile)} "
                f"--patch {ROOT}/no-session-log.patch.yml --dsh-home {logs}/dsh-home "
                + ("--session-id task " if NEUTRAL_NAMES else "")   # blocked runs: no rig name
                + f"--out-dir {logs} > {logs}/dsh-stdout.txt 2> {logs}/dsh-stderr.txt; "
                f"status=$?; rm -f {INSTRUCTION_PATH}; exit $status"
            ),
            env=env,
        )

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        # Each model response is an event carrying its own usage, e.g. assistant/message
        # {"usage": {"inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"}}.
        # Notifications repeat the same events, so only events are counted.
        total = Usage()
        for record in iter_json_lines(self.logs_dir / "dsh-events.jsonl"):
            if record.get("kind") != "event":
                continue
            for block in find_usage_blocks(record.get("data")):
                parsed = usage_from_dict(block)
                if parsed:
                    total.add(parsed)
        if total.seen:
            context.n_input_tokens = total.input
            context.n_cache_tokens = total.cache_read
            context.n_output_tokens = total.output
