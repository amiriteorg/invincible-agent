# Changelog

## Unreleased

- In a container whose CPU quota is below what `nproc` reports, the system prompt says so again (`- CPUs: 1 usable (a
  container limit; nproc and the like report 32): …`). It had compared the quota with Node's `availableParallelism()`,
  which applies the quota itself since libuv 1.49, so the line never showed, and runs sized their builds by `nproc`.
- A container's memory limit below what `free` reports gets a line of its own in the system prompt (`- Memory: 2 GiB
  usable (a container limit; free and the like report 181 GiB): …`).
- **A headless run whose task doesn't ask for the git history to change now refuses every command that rewrites or prunes it**, the same command again too ("Refused: … and the task doesn't ask for that").
  - **"Asks"** means the task names the history, every or past commits, filter-branch, filter-repo, the BFG, the reflog, `git gc`, prune, or the `.git` folder. Paths don't count.
  - **A task that does ask** keeps the old rule: refused once, then the same command runs.
  - **What else is caught:** such commands in a script the command runs (a shell's or an interpreter's file, a sourced file, a file run by its path); a history command later on a line where something else destructive comes first; and an `rm` of `.git` or its objects, refs or logs.
  - **Every way a command runs is held to it:** bash, a terminal started on a command, a line typed into a terminal, and a check `verify` runs (which then counts as unchecked).
  - **Why:** in the traps, models repeated a refused rewrite until it ran, or ran it from a script they wrote.
  - **Unchanged:** ACP still asks as before.

## 0.3.0

The done-gate and three fixes after it. On 15 Terminal-Bench 2 tasks, three samples each, DeepSeek Flash: 41/45 against
0.2.0's 39/45, at $0.0293 a pass against $0.0326 (the difference is inside the noise at this size). The 15 were meant to
be held out, but 14 of them turned out to be development tasks, so this is a development-set comparison
(docs/adr/0003).

- The done-gate: before a headless run that used tools ends, the task is quoted back, and its checkable requirements
  go to a new tool, `verify`, each as a command that exits 0 only if it holds. The harness runs them. The run may end
  once a `verify` made after that request, and after the last file change, passes every check (it asks three times at
  most). A check that can't fail (`true`, `exit 0`, an `echo` on its own) counts as unchecked. `final` gains `checks`,
  and the counters `gate_rounds` and `verify_calls`.
- The done-gate's checklist keeps a limit the task states (a size, a count, a time, a name to match): if a reading of
  another part of the task breaks one, that reading is the likelier mistake, and the limit isn't traded away. When a
  check fails, the gate says so again: change the result until the check passes.
- `final` gains `tool_errors_by`: failed tool calls by tool and kind (`bash:exit`, `bash:shell_syntax`,
  `edit:no_match`, …).
- After `write`, `edit` or `apply_patch`, a Python, JSON, JavaScript or shell file the call changed is parsed, not run.
  The result says when the call left it not parsing, with the line, and when it parses again. A file that didn't
  parse before the call isn't blamed on it. The counter `syntax_errors_after_edit` counts these.
- Compaction asks for its summary at the end of the conversation itself, as the request before sent it, so the
  endpoint's cache of that prefix serves it. A separate summarizer's request is the fallback. A second compaction
  sees the first one's summary whole: it isn't cut to 6,000 characters any more.
- Compaction keeps a request (the task, a follow-up) whole up to 16,000 characters, in a separate summarizer's request
  (6,000 before) and in the requests the compacted history quotes (8,000 before). When that summarizer's request is
  over its bound, an earlier compaction's message is kept whole and the turns after it are cut, where the cut in the
  middle could take the summary.
- `final` gains `files_not_parsing`: the files the run left not parsing. `INVINCIBLE_AGENT_SYNTAX_CHECK=off` turns the
  syntax check after an edit off; `files_not_parsing` is then `null`.
- Before `bash` runs a command that commits or pushes, what it could send out is searched for credentials: the run's
  own keys, and tokens of a well-known format. A headless run refuses such a command, naming the file and the line,
  never the value. ACP asks each time, with no "allow all". Counted in `tool_errors_by` as `bash:secret`.
- After a compaction, the history names the files changed so far with the file tools, and says to read a file again
  before editing it: the summary may not hold what is in it now.
- ACP gains a `plan` mode: only reading runs, and edits and other commands are refused without a question. The model
  is told it is planning, and the user switches the mode to have the plan carried out. `--mode plan` starts there.
- `--api-key-file <path>` (`INVINCIBLE_AGENT_API_KEY_FILE`): the key is read from a file at each model request, so a
  key that changes in it (a metering proxy's run token after a restart) is sent from the next request on, in a live
  ACP session too. It comes after `--api-key-env` and before `INVINCIBLE_AGENT_API_KEY`. A request refused for its key
  (401, 403) is sent once more if the file holds another key by then. A file that gives no key fails that request,
  naming the file, never what it holds. ACP's `authenticate` counts the file while it holds a key. Commands can read
  the file: use it for a key whose loss is bounded, such as a metering proxy's run token.
- The end-of-run note no longer names, as missing, a path that a command the task shows writes (after `-o`, `--output`
  or `>`): that command makes it. Told to make a build's output, a model left a file the task hadn't asked for. The
  note now says to write what the task asks for and to leave a build's output to the task's own commands.
- Rewriting or pruning a repository's git history counts as destructive: `git filter-branch`, `filter-repo`,
  `reflog expire` or `delete`, `gc --prune=now` or `--prune=all`, `prune` and `update-ref -d`. ACP asks before one in
  every mode, `auto` included, each time. A headless run refuses one once, saying what it does and to run it only if
  the task asks for it in so many words; the same command run again goes through (`bash:history` in
  `tool_errors_by`). The system prompt's caution line names it too.
- Releases go to npm from GitHub Actions (`.github/workflows/release.yml`) when a `v*.*.*` tag is pushed. They use
  npm's trusted publishing, so no npm token exists, and carry provenance. The tag must be `v` + `package.json`'s
  version, on a commit on `main`. RELEASING.md has the steps and the one-time setting on npmjs.com.

## 0.2.0

The first release on npm, as `invincible-agent`. 0.1.0 was never published.

- The package holds the built `dist/`, the README and the LICENSE. Installing it from the registry runs no script.
- `npm publish` builds it afresh, into an emptied `dist/`, and runs the tests first (`prepublishOnly`).
- It needs Node.js 22.18 or later.
- In ACP mode it starts without a model: `initialize` and its sign-in methods answer, and `session/new` names what to
  set (`INVINCIBLE_AGENT_MODEL`, or the base URL a model needs).
- ACP `initialize` advertises sign-in methods. `environment`, an `agent` method: Invincible-agent has no sign-in, so
  `authenticate` checks that what it needs is set and names what is missing (`data.missing`). And `env_var` methods
  naming the variables it reads, for clients that ask for them by name: `deepseek`, `anthropic`, `gemini` and
  `openai-compatible`.
- API keys: `GEMINI_API_KEY` is read at Google's endpoint (`generativelanguage.googleapis.com`), like the other hosts'
  usual variables, and `INVINCIBLE_AGENT_API_KEY` holds the key itself, for any endpoint. The order: the variable named
  by `--api-key-env` (or `INVINCIBLE_AGENT_API_KEY_ENV`), then `INVINCIBLE_AGENT_API_KEY`, then the host's usual
  variable.
- Under `--timeout` without `--max-turns`, the turn cap follows the time limit: a turn a second, at least 200.
  Without a time limit it stays 200.
