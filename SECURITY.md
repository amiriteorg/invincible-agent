# Security

## Reporting a vulnerability

Report it privately, through GitHub. On this repository's **Security** tab, choose **Report a vulnerability**. That opens a
private advisory only the maintainers see.
- **Don't** open a public issue, pull request or discussion with the details.
- **If the button isn't there,** open an issue asking for a private contact, with no details in it.

**Include:**
- the version (`invincible-agent --version`) and how you ran it: headless or ACP, its options, and the model's
  provider;
- the smallest steps or input that show the problem;
- what an attacker gains, and what they must control to get it: the task, a file the agent reads, a tool's output, an
  MCP server, or the model's endpoint.

The fix goes out as a new patch release of the latest version, with a GitHub security advisory. Older versions don't
get fixes, so upgrade to the latest. Test only against systems you own.

## Scope

**In scope:** the `invincible-agent` package, its CLI, and its headless and ACP modes. That covers any way past the
protections listed below through the harness itself, for example:
- a file tool reaching outside the folder it should keep to;
- an ACP action that should ask and doesn't;
- a key that should stay hidden reaching a command, the model, a transcript or a log;
- the release workflow publishing what it shouldn't.

**Out of scope:**
- **What the commands it runs can do.** That is the design: see below.
- **A model that is talked into misusing the access it was given,** for example by text in a file it reads. The harness
  tells the model to treat tool output as data, not instructions, but it can't guarantee the model obeys. A way the
  harness makes such misuse easier is in scope.
- **The benchmark rig under `bench/`,** which isn't part of the package. If you find there a way to read its keys,
  report it the same private way anyway.
- **Bugs in a dependency** (the Agent Client Protocol SDK, zod) belong upstream. Tell us too, if Invincible-agent is
  affected.

## What the harness does and doesn't sandbox

**Invincible-agent is not a sandbox.** Commands run as the user who started it, with that user's files, network and
environment, minus the variables listed below. `bash` and the terminal tools aren't confined to the working folder. To
bound what a run can reach, run it in a container or a virtual machine, or as a user that has only what the task needs.
The benchmark rig runs it in throwaway task containers.

What it does do (the README has the details):
- **File tools keep to the working folder.** `read`, `write`, `edit`, `apply_patch` and the search tools refuse a path
  outside it. With `--allow-outside` they don't; in ACP, such a path asks the client unless `--allow-outside` is given.
  [Options](README.md#options)
- **ACP asks before actions,** by mode:
  - `ask`: before edits and commands;
  - `accept-edits`: before commands that don't only read inside the folder;
  - `plan`: runs only reading;
  - `auto`, the default: only before destructive commands that reach past the folder. Those ask every time, with no
    "allow all".

  [ACP](README.md#acp)
- **Destructive commands** are recognized and recorded, even inside `sudo`, `sh -c`, `eval`, `xargs` and `find -exec`:
  `rm -r` outside the folder, a forced push, writing a disk, rewriting git history.
  - **Headless runs** have no one to ask. They run every destructive command, in the folder or past it, each with a
    notice. They refuse the usual commands that rewrite or prune git history unless the task asks for it, and refuse once
    to remove a repository that was there before the run. That catches mistakes; it isn't a barrier: a model can still
    reach the history another way (inline Perl or Node, `find -delete`, `mv`).
  - **Git history lost in a headless run** can be got back from a copy made before it, kept only if some was lost, in a
    folder only its user can read. The copy holds what was removed, a secret too, until it is deleted. It is no backup
    against a model set on destroying the history: that model could delete the copy too.
  - **`INVINCIBLE_AGENT_BLOCK`** refuses named commands in every mode.
- **Keys:**
  - **Never on the command line.** An API key comes from an environment variable or a file.
  - **Hidden from commands.** Commands don't see the key in use, any variable holding it, `INVINCIBLE_AGENT_*`, or the
    key variables the provider table knows, unless `--pass-env` names one.
- **Secrets in tool output** (the agent's own keys, and tokens of well-known formats) are masked before the model, the
  client, the transcript or a kept session sees them. This is on by default in ACP, and off in headless runs, where a
  task may need a key it is given.
- **A commit or push that would send a credential** is refused in a headless run, and asked about in ACP each time.
- **Spend:** `--max-budget-usd` caps what a run may spend on the model.

All of these guard against mistakes, not against an adversary. A command that writes a script and runs it, or builds a
command at run time, gets past the command checks, and nothing stops a command from reading a file its user can read.
That includes `--api-key-file`'s file, so give it a key whose loss is bounded, such as a metering proxy's run token.

## Releases

Releases are built and published by `.github/workflows/release.yml`, using npm trusted publishing (no npm token
exists) and provenance. A version published that way can be checked with `npm audit signatures`. See
[RELEASING.md](RELEASING.md).
