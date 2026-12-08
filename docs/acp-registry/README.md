# Invincible-agent in the ACP Registry: the entry, prepared

`invincible-agent/` is Invincible-agent's entry for the public ACP Registry
(https://github.com/agentclientprotocol/registry). It holds `agent.json` and `icon.svg`, named as that repository
wants them, so the folder is copied as it stands to the registry's top level in the PR that adds it. That PR is opened
by the project, after the npm publish, not from here.

## Before the PR

1. **`invincible-agent@0.2.0` is on npm.** The entry pins that exact version: the registry refuses `@latest` and
   checks the version matches. The published 0.2.0 must have the ACP sign-in methods (#82). From then on the registry
   moves the version itself, hourly, to npm's latest.
2. **Invincible-agent answers `initialize` with no model set.** The registry starts an agent with a fresh HOME and
   none of Invincible-agent's variables. `invincible-agent acp` exits 2 before `initialize` when
   `INVINCIBLE_AGENT_MODEL` is unset, and the auth check fails. One of these has to land first:
   - **(a)** The entry sets a default model, under `distribution.npx`:
     `"env": { "INVINCIBLE_AGENT_MODEL": "<model>" }`. The schema allows it, and the name isn't one the registry
     reserves. But it picks a model for every user of the entry.
   - **(b)** ACP mode starts without a model, and says what to set when a session opens. The entry stays as it is.
3. **Check the icon.** It is a placeholder: a shield, half filled, 16×16, in `currentColor`. Replace it if the project
   has a mark.

## What the registry's CI checks

From its CONTRIBUTING.md, AUTHENTICATION.md and `.github/workflows/`, read at f14e042. The Build Registry workflow
runs on a PR that changes an `*/agent.json` or `*/icon.svg`:

- **Schema:** `agent.schema.json`. `id`, `name`, `version`, `description` and `distribution` are required, and
  `license_url` too by its own rule. An npx distribution takes `package`, `args` and `env` only.
- **The id:** lowercase letters, digits and hyphens. It starts with a letter, matches its folder's name, and is unique.
- **The version:** `x.y.z`. The npx package's version must equal it, and `@latest` is refused.
- **URLs:** the npm package must exist on registry.npmjs.org. The `license_url` is checked again by a nightly job.
- **The icon:** `icon.svg` is required. It must be valid SVG with no HTML comments, square, 16×16, and use
  `currentColor`, `none` or `inherit` for every fill and stroke.
- **Authentication** (`verify_agents.py --auth-check`, one job per agent, on ubuntu-latest with Node `lts/*`):
  - It runs `npx --prefix <sandbox> --yes invincible-agent@0.2.0 acp`, with a fresh HOME, a short list of passed-through
    variables, and the entry's `env`, less reserved names.
  - It sends `initialize`, with `terminal-auth` in `_meta`.
  - It needs `authMethods` with at least one `agent` or `terminal` method; a method's `type` is read, else its `_meta`,
    else `agent`. Invincible-agent's `environment` method is an `agent` method; its `env_var` methods don't count, and
    don't fail the check.
- **Lint and tests:** ruff and pytest on the registry's own code. A new entry doesn't touch them.

## Checked here, on 8 Dec 2026

- **The entry and icon:** the registry's own `build_registry.process_entry`, with `SKIP_URL_VALIDATION=1`, as its
  CONTRIBUTING says to use before a package is published. No errors. A copy with `@latest`, and a copy with
  `fill="#FF0000"`, failed as they should.
- **Authentication:** the registry's `client.run_auth_check`, against a tarball packed from main at fd408de (#82), run
  the way `verify_agents.py` runs an npx entry. For a local tarball, npx takes `--package=<tarball> invincible-agent`
  in place of the published name.
  - As drafted, with no `env`: fails. "No model", before `initialize`.
  - With option (a)'s `env`: passes, with `environment(agent)`, `deepseek(env_var)`, `anthropic(env_var)`,
    `gemini(env_var)` and `openai-compatible(env_var)`.

Run the same checks again on the published package before opening the PR, from a clone of the registry:

```sh
SKIP_URL_VALIDATION=1 uv run --with jsonschema .github/workflows/build_registry.py   # before the publish; without it after
python3 .github/workflows/verify_agents.py --auth-check --agent invincible-agent
```
