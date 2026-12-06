"""A trial's agent timeout, worked out the way Harbor 0.28 works it out.

Harbor enforces the limit around the agent but does not hand it to the adapter. An agent that
can pace itself (Invincible-agent's ``--timeout``) needs it, so this rebuilds it from the trial's
``config.json`` and the task's ``task.toml`` in Harbor's task cache, with Harbor's rule:
``min(override or task timeout, max_timeout_sec) * (agent_timeout_multiplier or
timeout_multiplier)`` (``Trial._compute_agent_timeout_sec``). Standard library only.
"""

from __future__ import annotations

import json
import tomllib
from pathlib import Path


def task_timeout_sec(tasks_dir: Path, task_name: str) -> float | None:
    for toml_path in sorted(tasks_dir.glob(f"*/{task_name}/task.toml")):
        try:
            value = tomllib.loads(toml_path.read_text()).get("agent", {}).get("timeout_sec")
        except (OSError, ValueError):
            continue
        if value is not None:
            return float(value)
    return None


def trial_agent_timeout_sec(trial_dir: Path, tasks_dir: Path) -> float | None:
    """The agent timeout Harbor applies to this trial, or None if it cannot be worked out."""
    try:
        config = json.loads((trial_dir / "config.json").read_text())
    except (OSError, ValueError):
        return None
    agent = config.get("agent") or {}
    base = agent.get("override_timeout_sec")
    if not base:
        task = config.get("task") or {}
        name = Path(str(task.get("path") or task.get("name") or "")).name
        base = task_timeout_sec(tasks_dir, name) if name else None
    if not base:
        return None
    cap = agent.get("max_timeout_sec")
    multiplier = config.get("agent_timeout_multiplier")
    if multiplier is None:
        multiplier = config.get("timeout_multiplier") or 1.0
    return min(float(base), float(cap) if cap else float("inf")) * float(multiplier)
