"""Helpers shared by the rig's Harbor adapters."""

from __future__ import annotations

import os
import shlex
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from harbor.agents.agent_auth_resolution import ModelConnectionSpec, ProviderAccess
from harbor.environments.base import BaseEnvironment
from harbor.models.model_api_format import ModelApiFormat

# Usage parsing lives in invbench.usage (no Harbor import); re-exported for the adapters.
from invbench.usage import Usage, find_usage_blocks, iter_json_lines, usage_from_dict

__all__ = [
    "INSTRUCTION_PATH",
    "KEY_ENV",
    "Endpoint",
    "Usage",
    "find_usage_blocks",
    "host_cache_dir",
    "iter_json_lines",
    "model_connection_spec",
    "resolve_endpoint",
    "upload_text",
    "usage_from_dict",
]

# In blocked runs (bench/run.sh sets INVBENCH_NEUTRAL_NAMES=1) nothing the agent can see inside the
# container names the rig: in the full run one agent read "invbench" off the instruction file's
# name, searched the web for it and found its way to the benchmark.
NEUTRAL_NAMES = os.environ.get("INVBENCH_NEUTRAL_NAMES", "") == "1"

# The variable that carries the model API key inside a task container, for adapters whose
# harness can read the key from any named variable. Harbor redacts *_KEY values in its logs.
KEY_ENV = "MODEL_API_KEY" if NEUTRAL_NAMES else "INVBENCH_MODEL_API_KEY"

# The rig's own instruction file inside the container; removed after the harness exits.
INSTRUCTION_PATH = "/tmp/task.txt" if NEUTRAL_NAMES else "/tmp/invbench-instruction.txt"


def model_connection_spec(*, anthropic: bool = True) -> ModelConnectionSpec:
    """OpenAI chat-completions by default (Anthropic messages when asked), Harbor-resolved."""
    formats = [ModelApiFormat.OPENAI_CHAT_COMPLETIONS]
    if anthropic:
        formats.append(ModelApiFormat.ANTHROPIC_MESSAGES)
    return ModelConnectionSpec(
        default_provider="openai",
        inject_default_base_url=True,
        agent_provider_access=ProviderAccess(
            api_key_candidate_names=["OPENAI_API_KEY"],
            base_url_candidate_names=["OPENAI_BASE_URL"],
        ),
        api_key_destination_names={"default": KEY_ENV},
        base_url_destination_names={"default": None},
        supported_api_formats=formats,
        default_api_format_by_provider={"default": ModelApiFormat.OPENAI_CHAT_COMPLETIONS},
    )


@dataclass(frozen=True)
class Endpoint:
    model_id: str
    base_url: str
    api_format: ModelApiFormat
    api_key: str


def resolve_endpoint(connection: Any, model_name: str | None) -> Endpoint:
    """The model, URL, protocol and key Harbor resolved for this trial; fail loudly if partial."""
    model_id = connection.model_id or (model_name or "").split("/", 1)[-1]
    base_url = (
        connection.execution_base_url
        or connection.candidate_base_url
        or connection.inferred_base_url
    )
    api_format = connection.model_api_format or ModelApiFormat.OPENAI_CHAT_COMPLETIONS
    if not model_id:
        raise ValueError("no model given: pass -m provider/model")
    if not base_url:
        raise ValueError(f"no endpoint resolved for {model_name!r}: pass --base-url")
    if not connection.api_key:
        raise ValueError(f"no API key resolved for {model_name!r}")
    return Endpoint(model_id, base_url.rstrip("/"), ModelApiFormat(api_format), connection.api_key)


async def upload_text(
    environment: BaseEnvironment, content: str, remote_path: str, *, mode: str = "0644"
) -> None:
    """Write a text file into the container (via a host temp file)."""
    with tempfile.TemporaryDirectory(prefix="invbench-") as tmp:
        local = Path(tmp) / Path(remote_path).name
        local.write_text(content, encoding="utf-8", newline="")
        await environment.upload_file(local, remote_path)
    await environment.exec(
        command=f"chmod {mode} {shlex.quote(remote_path)}", user="root"
    )


def host_cache_dir(name: str) -> Path:
    """Host folder for large harness downloads, shared by every trial of every run."""
    root = Path(os.environ.get("INVBENCH_CACHE", "/srv/invincible-bench/cache/artifacts"))
    path = root / name
    path.mkdir(parents=True, exist_ok=True)
    return path
