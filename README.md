# Invincible-agent

A coding-agent harness: give it a task and a repository, and it plans, edits, runs and checks its work until the task
is done. It is built to beat Claude Code and OpenCode on the same model, and that claim is measured, not asserted.

Invincible Wrangler, Invincible's orchestrator (a fork of [T3 Code](https://github.com/pingdotgg/t3code)), drives it
over the Agent Client Protocol, like any other agent.

## How "beats" is measured

- **Same model for every harness.** Open models first (DeepSeek, Kimi, Qwen, GLM); a harness is compared on the model
  it is given, not a better one.
- **Public tasks:** [Terminal-Bench 2](https://www.tbench.ai) through Harbor, and a fixed slice of SWE-bench Verified.
  Plus Invincible's own tasks.
- **Every run is published** with the harness versions, model, date, pass rate, cost and time. That includes runs it
  loses.

## Shape

- `invincible-agent -p "<task>"`: headless, for scripts and benchmarks.
- `invincible-agent acp`: the Agent Client Protocol over stdio, for editors and Invincible Wrangler.
- Models over OpenAI-compatible and Anthropic-compatible APIs.
- Tools:
  - a persistent shell that survives long-running processes and timeouts;
  - read, edit, write and search;
  - a plan it keeps up to date.

## Status

Started in December 2026. There is nothing to install yet.

## License

[Apache-2.0](LICENSE).
