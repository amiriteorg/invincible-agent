# Changelog

## Unreleased

## 0.8.0

Several models at once, each with its own key. Without a list of them, nothing changes. No prompt, tool description or
refusal changed, so no benchmark was run.

- **Several models at once, each with its own endpoint and key, and smart routing over them.** `INVINCIBLE_AGENT_ROUTES`
  lists them, the everyday one first and the strongest last. `--model`, or an ACP client's model menu, picks one, and that
  one alone is used. `--model auto`, the default with a list, routes between them.
  - **It changes the model on facts:** to another when a key is refused, out of credit or rate limited or an endpoint is
    down, and up to a stronger one when a check keeps failing, `verify` fails twice, the same call is repeated, every call
    fails for four turns, or the replies are empty or garbled. In ACP, plan mode and `/review` start on the strongest.
  - **Said each time:** a `route` event, a thought in ACP, and `route_changes` in the final counters.
  - **Not measured:** whether it solves more, or costs less, than one model alone. Nothing changes without a list, and no
    prompt or tool description did.
- **Added fields:** `model` in the `usage` event, the model that answered. In ACP, under smart routing, a prompt's reply
  gives its cost in `_meta["invincible-agent/costUsd"]`.
- **A conversation moved to another endpoint** leaves behind what the first one sent for itself (thinking, thought
  signatures, reasoning); one moved to a model that isn't shown images has a note in place of each.

## 0.7.0

History that gets past 0.6.0's guard can now be got back, within the limits below. No prompt, tool description or
refusal changed, so no benchmark was run. This release also brings npm the README that says what the guard misses.

- **A headless run keeps a copy of the git history it lost.** Before it starts, it copies the history of the repository
  it works in, and of those up to three folders below. If the run removed commits or other objects that a ref or a reflog
  named, by any means, the copy stays, and a `history_copy` notice says what went and where the copy is. Otherwise the
  copy is deleted.
  - **It holds what was removed,** a leaked secret too: delete it once you don't need it. Only you can read it, and a
    later run removes it after 30 days.
  - **Where:** `~/.local/state/invincible-agent/history`, or `INVINCIBLE_AGENT_HISTORY_COPIES` (`off` makes none).
  - **Limits:** 5 seconds and 500 MB a run (packs are hard-linked where they can be, and take no space). A repository past
    them, or whose files iCloud keeps elsewhere, isn't copied, and a notice says so. Uncommitted changes aren't history,
    and aren't copied.
  - **Unchanged:** what the run refuses, and what the model is told. ACP sessions make no copy: they ask first.

## 0.6.0

Two guards for headless runs. ACP sessions still ask as before, and no prompt or tool description changed.

Each was measured before it merged (bench/plans/README.md, `history-guard` and `history-guard-repo`; 22 Dec 2026,
DeepSeek Flash, five git tasks, three trials an arm), and both arms passed 12 of 15 each time. Development tasks only.
The repository guard fired in no trial, so its run shows no harm, not a gain.

**Corrected on 23 Dec 2026: the history guard refuses the usual commands, but doesn't keep a determined model from the
history.** These notes had said that unrefused prunes went from 14 to 0. The count knew only git's own commands and
`rm`. In all nine guarded trials of the one task that needs old objects gone (git-leak-recovery), the model was refused,
then got them out another way: by inline Perl or Node, `find -delete`, `mv`, or an edited reflog and a plain `git gc`.

- **A headless run whose task doesn't ask for the git history to change now refuses the commands it knows to rewrite or prune it**, the same command again too ("Refused: … and the task doesn't ask for that").
  - **"Asks"** means the task names the history, every or past commits, filter-branch, filter-repo, the BFG, the reflog, `git gc`, prune, or the `.git` folder. Paths don't count.
  - **A task that does ask** keeps the old rule: refused once, then the same command runs.
  - **What else is caught:** such commands in a script the command runs (a shell's or an interpreter's file, a sourced file, a file run by its path); a history command later on a line where something else destructive comes first; and an `rm` of `.git` or its objects, refs or logs.
  - **Every way a command runs is held to it:** bash, a terminal started on a command, a line typed into a terminal, and a check `verify` runs (which then counts as unchecked).
  - **Why:** in the traps, models repeated a refused rewrite until it ran, or ran it from a script they wrote.
  - **Not caught:** history files removed or changed any other way (inline Perl, Python or Node, `find -delete`, `mv`,
    `sed -i`), and a plain `git gc`, which drops objects older than two weeks that nothing refers to.
  - **Unchanged:** ACP still asks as before.
- **A headless run refuses once to remove a whole git repository that was there before it** (`rm -rf app`, a bare
  `project.git`, a glob that matches one, a script that does it). It says what would go; the same command again runs, so a
  task that wants the folder gone still gets it. A repository the run made itself is removed as before. Not caught: one
  below the folder removed, or removed by `find`.

## 0.5.1

A security fix in how shell commands are judged before they run, and one MCP fix. No prompt or tool description changed,
so no benchmark was run.

- Security: commands that only seemed to read ran without asking in ACP's `accept-edits` and `plan` modes. Some wrote a
  file, some ran a program from the folder, and some read outside it. They now ask, or in `plan` are refused:
  `printf -v` and `%n`, options cut short (`sort --outp=`) or in a cluster (`tree -ao`), what a glob or a brace could
  turn into an option (`rg TODO *`, with a file named `--pre=sh`), a filter in a file (`jq -f`), and links that lead
  outside when a glob matches them or the command follows them.
- Security: after a shift in arithmetic (`n=$((1 << 20))`), the lines that followed weren't looked at, as if they were
  a heredoc's. A destructive command there ran without the question every ACP mode owes it, and without its notice in
  a headless run, and `INVINCIBLE_AGENT_BLOCK` missed it. The same went for a `<<` in `${…}`, `$[…]` or
  `a[…]=`, an escaped quote in `$'…'`, and a heredoc whose delimiter has an escape in quotes.
- A call to an HTTP MCP server whose reply ends without the answer (a 202, an empty body, an event stream that closes
  early) fails at once and says so. It had waited out the call's five minutes.

## 0.5.0

One fix, measured before it merged (bench/plans/README.md, `command-paths`; 14 Dec 2026, DeepSeek Flash, against
0.4.0): on polyglot-rust-c, 16 interleaved rounds, 2/16 -> 11/16; on the 14 development tasks, 40/42 -> 41/42; the
traps unchanged at 50/54. Development tasks only: it says nothing yet about tasks it wasn't mined from.

- The end-of-run note and the done-gate's missing-path line no longer name a program that a command the task shows
  builds and runs (`rustc /app/x/main.rs && /app/x/main 3`), when the task mentions it only there: an agent told it
  was missing built it, and a checker that wants only the source failed the task. A path the prose names, one alone
  in its own code span, any file with an extension, and a program no shown command builds are still named. New trap:
  `user-runs-build`.

## 0.4.0

The first release on npm since 0.2.0: 0.3.0's tag never published (npm refused its upload with a 404 on 9 December),
so 0.4.0 carries 0.3.0's changes below as well as these.

- MCP servers the client offers over the ACP connection itself (the ACP RFD "MCP-over-ACP": `"type": "acp"` in
  `session/new`'s `mcpServers`): their tools join the session like any MCP server's, each call an `mcp/message` request
  to the client, with no MCP handshake. A client with tools of its own (an app that isn't on the agent's computer, such
  as a CAD app on an iPad) can offer them without opening a port. It's off unless asked for (`--mcp-over-acp`, or
  `INVINCIBLE_AGENT_MCP_OVER_ACP=on`), and only then does `initialize` say so with `mcpCapabilities.acp`: T3 Code
  offers its own server that way to an agent that says it takes them, on a draft of the RFD (`mcp/connect`, then
  `mcp/message` by `connectionId`) this connect-less binding doesn't speak, so advertising it by default would lose T3's
  tools. A server offered over ACP without it is left out, and said so. A reply over ACP is held to the same 32 MB as a
  stdio or HTTP server's. The ACP layer uses the SDK's unstable entry for this, as the stable schema refuses such a
  server.
- In a container whose CPU quota is below what `nproc` reports, the system prompt says so again (`- CPUs: 1 usable (a
  container limit; nproc and the like report 32): …`). It had compared the quota with Node's `availableParallelism()`,
  which applies the quota itself since libuv 1.49, so the line never showed, and runs sized their builds by `nproc`.
- A container's memory limit below what `free` reports gets a line of its own in the system prompt (`- Memory: 2 GiB
  usable (a container limit; free and the like report 181 GiB): …`).

- The system prompt's cleanup rule is narrower: remove only what you made to test with, never what the task asked for
  or what its stated commands produce. It had said that temporary files that would get in the way are removed, which a
  run read as leave to undo what the task's own commands had made.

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
