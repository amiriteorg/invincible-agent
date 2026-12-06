"""Harbor adapter for Factory's Droid CLI, run headless (``droid exec``) on a bring-your-own-key model.

Install: the official release binary for linux/x64 (``downloads.factory.ai``), fetched once on the
host, checked against its published SHA-256 and copied into each task container (it is ~360 MB).
Model: a BYOK "custom model" in ``~/.factory/settings.json`` that points at the resolved endpoint
(``generic-chat-completion-api`` for OpenAI chat completions, ``anthropic`` for Anthropic messages)
and reads its key from an environment variable, so the key is never written to a file.
Run: ``droid exec --skip-permissions-unsafe -m custom:invbench -o stream-json -f <task file>``, telemetry, cloud
session sync and auto-update off. The adapter fails the trial if Droid reports any other model.

Docs: https://docs.factory.ai/cli/byok/overview.md, https://docs.factory.ai/cli/droid-exec/overview.md
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import shlex
import urllib.request
from pathlib import Path
from typing import Any, override

from filelock import FileLock

from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext
from harbor.models.model_api_format import ModelApiFormat

from invbench.agents._common import (
    INSTRUCTION_PATH,
    KEY_ENV,
    Usage,
    find_usage_blocks,
    host_cache_dir,
    iter_json_lines,
    model_connection_spec,
    resolve_endpoint,
    upload_text,
    usage_from_dict,
)

DEFAULT_VERSION = "1.28.0"
RELEASE_URL = "https://downloads.factory.ai/factory-cli/releases/{version}/linux/{arch}/droid"
MODEL_ID = "custom:invbench"
OUTPUT = "droid.jsonl"
# Variables Droid might honour that could send requests anywhere but the configured endpoint.
SCRUBBED_ENV = (
    "ANTHROPIC_BASE_URL ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN OPENAI_BASE_URL OPENAI_API_KEY "
    "FACTORY_API_KEY"
)


def _download_verified(version: str, arch: str) -> Path:
    """Fetch the release binary into the host cache once and verify its SHA-256."""
    target_dir = host_cache_dir(f"droid/{version}/{arch}")
    target = target_dir / "droid"
    with FileLock(str(target_dir / ".lock")):
        if target.is_file():
            return target
        url = RELEASE_URL.format(version=version, arch=arch)
        with urllib.request.urlopen(url + ".sha256", timeout=60) as resp:
            expected = resp.read().decode().split()[0].strip().lower()
        partial = target_dir / "droid.partial"
        digest = hashlib.sha256()
        with urllib.request.urlopen(url, timeout=600) as resp, partial.open("wb") as out:
            while chunk := resp.read(1 << 20):
                digest.update(chunk)
                out.write(chunk)
        if digest.hexdigest() != expected:
            partial.unlink(missing_ok=True)
            raise RuntimeError(f"droid {version} {arch}: SHA-256 mismatch")
        partial.chmod(0o755)
        partial.rename(target)
    return target


class Droid(BaseInstalledAgent):
    """Factory Droid in exec mode with a custom (BYOK) model."""

    capabilities = AgentCapabilities(base_url=True)
    MODEL_CONNECTION = model_connection_spec(anthropic=True)

    def __init__(self, *args: Any, arch: str = "x64", **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._arch = arch

    @staticmethod
    @override
    def name() -> str:
        return "droid"

    @override
    def get_version_command(self) -> str | None:
        return "droid --version"

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        await self.ensure_system_dependencies(environment, ("curl", "ca_certificates", "git"))
        version = self._version or DEFAULT_VERSION
        binary = await asyncio.to_thread(_download_verified, version, self._arch)
        await environment.upload_file(binary, "/installed-agent/droid")
        await self.exec_as_root(
            environment,
            command=(
                "install -m 0755 /installed-agent/droid /usr/local/bin/droid && "
                "rm -f /installed-agent/droid && droid --version"
            ),
        )

    def _settings(self) -> dict[str, Any]:
        endpoint = resolve_endpoint(self.model_connection, self.model_name)
        anthropic = endpoint.api_format == ModelApiFormat.ANTHROPIC_MESSAGES
        return {
            "customModels": [
                {
                    "id": MODEL_ID,
                    "displayName": "invbench",
                    "model": endpoint.model_id,
                    "baseUrl": endpoint.base_url,
                    "apiKey": "${" + KEY_ENV + "}",
                    "provider": "anthropic" if anthropic else "generic-chat-completion-api",
                }
            ],
            "telemetry": {"enabled": False},
            "cloudSessionSync": False,
        }

    @override
    async def configure(self, environment: BaseEnvironment) -> None:
        remote = "/installed-agent/droid-settings.json"
        await upload_text(environment, json.dumps(self._settings(), indent=2), remote, mode="0644")
        await self.exec_as_agent(
            environment,
            command=(
                "mkdir -p ~/.factory && cp /installed-agent/droid-settings.json "
                "~/.factory/settings.json && chmod 600 ~/.factory/settings.json"
            ),
        )

    @override
    @with_prompt_template
    async def run(
        self, instruction: str, environment: BaseEnvironment, context: AgentContext
    ) -> None:
        endpoint = resolve_endpoint(self.model_connection, self.model_name)
        await upload_text(environment, instruction, INSTRUCTION_PATH, mode="0644")
        env = {
            KEY_ENV: endpoint.api_key,
            "FACTORY_DROID_AUTO_UPDATE_ENABLED": "false",
            "NO_COLOR": "1",
        }
        logs = self.environment_logs_dir.as_posix()
        # -f, not a positional prompt: an instruction that starts with "-" (pytorch-model-recovery
        # does) is otherwise parsed as an option and droid exits before the task starts.
        await self.exec_as_agent(
            environment,
            command=(
                f"unset {SCRUBBED_ENV}; "
                f"droid exec --skip-permissions-unsafe -m {MODEL_ID} -o stream-json "
                f"-f {INSTRUCTION_PATH} > {logs}/{OUTPUT} 2> {logs}/droid.stderr.txt; "
                f"status=$?; rm -f {INSTRUCTION_PATH}; exit $status"
            ),
            env=env,
        )
        self._check_model(self.logs_dir / OUTPUT)

    @staticmethod
    def _check_model(path: Path) -> None:
        """Droid may silently run an unknown custom ID on another model: refuse that."""
        for event in iter_json_lines(path):
            if event.get("type") == "system":
                seen = str(event.get("model") or event.get("modelId") or "")
                if seen and seen not in (MODEL_ID, "invbench"):
                    raise RuntimeError(f"droid ran model {seen!r}, not {MODEL_ID!r}")
                return

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        events = list(iter_json_lines(self.logs_dir / OUTPUT))
        total = Usage()
        # Prefer the final completion/result event's cumulative usage; else sum per message.
        for event in reversed(events):
            if event.get("type") in ("completion", "result") and isinstance(event.get("usage"), dict):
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
