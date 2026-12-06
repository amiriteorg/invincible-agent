"""Harbor adapters for harnesses Harbor does not ship: Droid, DeepSeek Harness, Invincible-agent.

Each is a ``BaseInstalledAgent``: Harbor starts the task container, the adapter installs the
harness into it, runs it headless on the task's instruction, and reports token usage back.
"""
