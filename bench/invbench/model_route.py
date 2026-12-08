"""Where a model's requests go: to its provider, or through the metering proxy.

Paid runs on a shared host go through the metering proxy (``bench/meter/`` in the repository, run as
``invmeter.service``). It holds the providers' keys and the spend caps, so the agent only ever holds a
run's token. Root opens the run and closes it on the proxy's control socket (``bench/meter.sh run``).

A task container reaches the proxy at the host's address on the rig's meter network
(``invbench-meter-net``, 172.31.242.1, port 8787; ``bench/meter.sh net`` makes it). The provider's own
hostname resolves to that address inside the container (``compose/meter.yaml``'s ``extra_hosts``). So
Invincible-agent's base URL keeps the provider's host, for example
``http://api.anthropic.com:8787/anthropic``. Everything Invincible-agent decides by host stays as it
is against the provider: images, Anthropic's thinking blocks, its reasoning checks. The proxy routes
by the path's first part, its upstream's name, and ignores the host.

Only Invincible-agent runs through the proxy: the cross-model study measures it. Gemini and Claude run
only through the proxy. DeepSeek also runs directly, as always, or through the proxy for parity
between the arms.

    python -m invbench.model_route shell --harness invincible-agent --model gemini/models/gemini-4-neon
    python -m invbench.model_route meter-env

print the route, and the meter network with the providers' hosts, as shell assignments for
``bench/run.sh`` and ``bench/meter.sh``. Standard library only.
"""

from __future__ import annotations

import argparse
import json
import shlex
import sys
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

# The rig's meter network and the proxy's address on it: agreed with the proxy's side (its
# install step's TASK_NET_ADDR). compose/meter.yaml and bench/meter.sh use the same values (tests check).
METER_NETWORK = "invbench-meter-net"
METER_SUBNET = "172.31.242.0/24"
METER_ADDRESS = "172.31.242.1"
METER_PORT = 8787

# The harbor --api-format of each kind of endpoint, and the path Invincible-agent appends to its base URL.
OPENAI = "openai_chat_completions"
ANTHROPIC = "anthropic_messages"
PATHS = {OPENAI: "/chat/completions", ANTHROPIC: "/v1/messages"}

METER_HARNESSES = ("invincible-agent",)


@dataclass(frozen=True)
class Provider:
    """A model provider as the proxy reaches it."""

    host: str  # the provider's API host: the container resolves it to the proxy
    upstream: str  # the proxy's name for it, the first part of the request path
    api_format: str  # OPENAI or ANTHROPIC
    endpoint: str  # where the proxy sends the request: the provider's own URL
    direct: bool  # whether the rig may also reach it directly, with its key from the host


# The upstreams as the proxy's install step configures them (bench/meter/install-ultra.sh).
PROVIDERS: dict[str, Provider] = {
    "deepseek": Provider(
        "api.deepseek.com", "deepseek", OPENAI, "https://api.deepseek.com/chat/completions", True
    ),
    # AI Studio's OpenAI-compatible endpoint, for models/gemini-4-neon.
    "gemini": Provider(
        "generativelanguage.googleapis.com",
        "gemini",
        OPENAI,
        "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
        False,
    ),
    # Anthropic's Messages API, for Claude.
    "anthropic": Provider(
        "api.anthropic.com", "anthropic", ANTHROPIC, "https://api.anthropic.com/v1/messages", False
    ),
}


class RouteError(ValueError):
    """A model or harness that can't go the asked way, and why."""


def split_model(model: str) -> tuple[str, str]:
    """``gemini/models/gemini-4-neon`` -> (``gemini``, ``models/gemini-4-neon``)."""
    provider, sep, model_id = model.partition("/")
    if not sep or not provider or not model_id:
        raise RouteError(f"model {model!r} is not provider/model")
    return provider, model_id


def meter_route(harness: str, model: str) -> dict[str, Any]:
    """The route through the metering proxy for this harness and model."""
    if harness not in METER_HARNESSES:
        raise RouteError(
            f"only {', '.join(METER_HARNESSES)} runs through the metering proxy, not {harness}"
        )
    name, model_id = split_model(model)
    provider = PROVIDERS.get(name)
    if provider is None:
        raise RouteError(
            f"the metering proxy has no upstream for {name!r} (it has {', '.join(PROVIDERS)})"
        )
    return {
        "via": "metering proxy",
        "upstream": provider.upstream,
        "host": provider.host,
        "endpoint": provider.endpoint,
        "api_format": provider.api_format,
        "model": model_id,
        # The container resolves the provider's host to the proxy: see the module's docstring.
        "base_url": f"http://{provider.host}:{METER_PORT}/{provider.upstream}",
        "proxy": f"{METER_ADDRESS}:{METER_PORT}",
    }


def trial_record(base_url: str, model_id: str, api_format: str, route: dict[str, Any] | None) -> dict[str, Any]:
    """A trial's record of where its model requests went: host, endpoint and model.

    ``route`` is the run's meter route (``meter_route``) for runs through the proxy, else None. A
    trial whose resolved endpoint isn't the route's raises: the record must say where requests went.
    """
    record: dict[str, Any] = {
        "via": "direct",
        "host": urlsplit(base_url).hostname,
        "endpoint": base_url.rstrip("/") + PATHS.get(api_format, ""),
        "model": model_id,
        "api_format": api_format,
    }
    if route:
        if (route.get("base_url"), route.get("model"), route.get("api_format")) != (
            base_url.rstrip("/"),
            model_id,
            api_format,
        ):
            raise RouteError(
                f"the trial resolved {base_url} {model_id} ({api_format}), not the run's route "
                f"{route.get('base_url')} {route.get('model')} ({route.get('api_format')})"
            )
        record.update(
            via=route["via"],
            upstream=route["upstream"],
            host=route["host"],
            endpoint=route["endpoint"],
            base_url=route["base_url"],
        )
    return record


def shell(harness: str, model: str) -> str:
    """The meter route as shell assignments for bench/run.sh."""
    route = meter_route(harness, model)
    values = {
        "METER_UPSTREAM": route["upstream"],
        "METER_API_FORMAT": route["api_format"],
        "METER_BASE_URL": route["base_url"],
        "METER_NETWORK": METER_NETWORK,
        "METER_SUBNET": METER_SUBNET,
        "METER_ADDRESS": METER_ADDRESS,
        "METER_PORT": str(METER_PORT),
        "METER_ROUTE_JSON": json.dumps(route, sort_keys=True),
    }
    return "".join(f"{k}={shlex.quote(v)}\n" for k, v in values.items())


def meter_env() -> str:
    """The meter network, the proxy's address on it and the providers' hosts, as shell assignments."""
    values = {
        "METER_NETWORK": METER_NETWORK,
        "METER_SUBNET": METER_SUBNET,
        "METER_ADDRESS": METER_ADDRESS,
        "METER_PORT": str(METER_PORT),
        "METER_HOSTS": " ".join(p.host for p in PROVIDERS.values()),
        "METER_UPSTREAMS": " ".join(p.upstream for p in PROVIDERS.values()),
    }
    return "".join(f"{k}={shlex.quote(v)}\n" for k, v in values.items())


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m invbench.model_route", description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    s = sub.add_parser("shell", help="the meter route as shell assignments")
    s.add_argument("--harness", required=True)
    s.add_argument("--model", required=True)
    sub.add_parser("meter-env", help="the meter network, the proxy's address and the providers' hosts")
    args = parser.parse_args(argv)
    try:
        sys.stdout.write(shell(args.harness, args.model) if args.command == "shell" else meter_env())
    except RouteError as exc:
        print(exc, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
