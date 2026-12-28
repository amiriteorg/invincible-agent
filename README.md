# Invincible-agent

A coding-agent harness: give it a task and a repository, and it plans, edits, runs and checks its work until the task
is done. It is built to beat Claude Code, OpenCode, Droid (Factory), Goose (Block) and DeepSeek's own harness on the
same model, and that claim is measured, not asserted.

Invincible Wrangler, Invincible's orchestrator (a fork of [T3 Code](https://github.com/pingdotgg/t3code)), drives it
over the Agent Client Protocol, like any other agent.

## How "beats" is measured

- **Same model for every harness.** Open models first (DeepSeek, Kimi, Qwen, GLM); a harness is compared on the model
  it is given, not a better one.
- **Public tasks:** [Terminal-Bench 2](https://www.tbench.ai) through Harbor, and a fixed slice of SWE-bench Verified.
  Plus Invincible's own tasks.
- **Every run is published** with the harness versions, model, date, pass rate, cost and time. That includes runs it
  loses.
- **A claim rests on held-out tasks only:** tasks nobody read while shaping the agent, fixed before the results.
  Terminal-Bench 2 has been read too much (87 of its 89 tasks) to carry a held-out claim, so it is reported as a
  development-set comparison. "Best" rests on a held-out sample of 100 SWE-bench Verified tasks, drawn by a fixed seed
  ([ADR 0003](docs/adr/0003-held-out-splits-and-claims.md)).

## Shape

- `invincible-agent -p "<task>"`: headless, for scripts and benchmarks.
- `invincible-agent acp`: the Agent Client Protocol over stdio, for editors and Invincible Wrangler.
- Models over OpenAI-compatible and Anthropic-compatible APIs.
- Tools:
  - a persistent shell that survives long-running processes and timeouts;
  - an interactive terminal (a real pseudo-terminal) for REPLs, full-screen programs and anything that asks on its
    terminal;
  - read, edit (one place, or several places and files at once with `apply_patch`, in the Codex-style patch
    format or as a unified diff), write and search; `read` shows a model that takes images a PNG, JPEG, GIF or WebP
    (up to 2576 pixels a side and 3.75 MB; up to eight, 12 MB at most, stay in the conversation, and past eight the
    older ones go together, down to the latest four, so the history before them changes once every five images);
  - a plan it keeps up to date;
  - `verify`: the task's requirements, each with a command that exits 0 only if it holds, run and reported passed or
    failed (the done-gate's tool, below).

## Install

It needs Node.js 22.18 or later, and git. (22.18 is the first Node 22 that runs the TypeScript sources without a flag,
which `npm start` and `npm test` do; the built `dist/` also runs on earlier 22.x releases, checked on 22.17.1.) From
GitHub, into a folder of its own:

```sh
npm install --allow-git=root --prefix ~/.invincible-agent git+https://github.com/amiriteorg/invincible-agent.git
export PATH="$HOME/.invincible-agent/node_modules/.bin:$PATH"   # and in your shell's profile
```

npm builds it on install (the `prepare` script runs `tsc`). Add `#<commit>` to the URL for a given commit.
`--allow-git=root` lets npm 12 fetch it from git, which it refuses by default; npm 10 ignores the setting. npm 11.19
and later may warn that the `prepare` script isn't covered by `allowScripts`, or was blocked; it has run by then, when
npm prepared the git package, and the install runs.

Not `npm install -g` from GitHub: npm builds a git package with an `npm install` of its own, which inherits `-g` and so
leaves out the devDependencies, and the build fails with `tsc: command not found` (npm 10.9.3, 11.18.0 and 11.19.0).

Or from a clone:

```sh
git clone https://github.com/amiriteorg/invincible-agent.git
cd invincible-agent
npm install        # installs and builds dist/
npm link           # puts invincible-agent on your PATH
```

[ripgrep](https://github.com/BurntSushi/ripgrep) (`rg`) makes `glob` and `grep` faster and respect `.gitignore`;
without it they fall back to a JavaScript search. Commands run in `bash`, or `sh` where there is no bash.

## Use

Headless, one task to completion:

```sh
export DEEPSEEK_API_KEY=...        # never pass a key as an argument
invincible-agent -p "Make the failing test in tests/test_parse.py pass" \
  --cwd ~/src/project \
  --provider openai --base-url https://api.deepseek.com --model deepseek-flash \
  --api-key-env DEEPSEEK_API_KEY
```

Progress goes to stderr and the model's final summary to stdout. With `--json`, stdout carries JSON lines instead (see
[The contract](#the-contract)). `-p -` reads the task from stdin.

Anthropic-compatible endpoints use `--provider anthropic`: Claude at `https://api.anthropic.com` (the default base URL
for that provider), or another vendor's endpoint such as `https://api.deepseek.com/anthropic`.

As an ACP agent (an editor or Invincible Wrangler starts it and speaks ACP on its stdin and stdout):

```sh
invincible-agent acp --provider openai --base-url https://api.deepseek.com --model deepseek-flash --api-key-env DEEPSEEK_API_KEY
```

### Options

| Option | Environment default | Meaning |
|---|---|---|
| `-p, --prompt <task>` | | The task; `-` reads it from stdin. |
| `--cwd <dir>` | | The working directory (default: the current one). |
| `--model <id>` | `INVINCIBLE_AGENT_MODEL` | The model. Required. |
| `--provider openai\|anthropic` | `INVINCIBLE_AGENT_PROVIDER` | Chat Completions or Messages. Default: `anthropic` when the base URL says so or the model is a Claude without a URL, else `openai`. |
| `--base-url <url>` | `INVINCIBLE_AGENT_BASE_URL` | The API's base URL. Required for `openai`. |
| `--api-key-env <NAME>` | `INVINCIBLE_AGENT_API_KEY_ENV` | The environment variable holding the key. Without it, a key file (`--api-key-file`) gives the key; without that, `INVINCIBLE_AGENT_API_KEY` holds the key itself, for any endpoint; without that, a known host's usual variable is used (`DEEPSEEK_API_KEY`, `OPENROUTER_API_KEY`, `MOONSHOT_API_KEY`, `ZAI_API_KEY`, `DASHSCOPE_API_KEY`, `OPENCODE_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` at `generativelanguage.googleapis.com`, …); a local server needs none. API keys only: a subscription's sign-in token (Claude's `sk-ant-oat…`, a Google OAuth token such as Gemini CLI's) is refused before any request, on every endpoint, so Claude is reached with an Anthropic API key and Gemini with a Gemini API key from Google AI Studio. |
| `--api-key-file <path>` | `INVINCIBLE_AGENT_API_KEY_FILE` | A file that holds the key (its contents, trimmed), read at each model request; a relative path is from the folder the agent starts in. A key that changes in the file is sent from the next request on, with no restart: a metering proxy's run token after it restarts, say. It comes after `--api-key-env` and before `INVINCIBLE_AGENT_API_KEY`. A request refused for its key (401, 403) is sent once more if the file holds another key by then, so a key changed under a live session costs no turn. A file that is missing, can't be read, is empty or holds a sign-in token fails that request, with an error that names the file, never what it holds; the request isn't sent. The path is no secret, but commands don't see the variable (no `INVINCIBLE_AGENT_` variable reaches them), and the key the file holds now is masked like any other key, where masking is on. Commands run as the agent's user, though, so they can read the file itself: masking hides its key in tool output, but doesn't stop a command from sending it somewhere. Use a key file for a key whose loss is bounded, such as a metering proxy's run token, or keep the file where the agent's commands can't read it. |
| `--max-turns <n>` | | Model turns at most. Default 200; under `--timeout`, a turn a second of the limit (at least 200), so turns don't end a run that has time left. |
| `--timeout <seconds>` | | Time limit for the run (default none). The model is told the limit up front, and how much is left after each tool result; at half time, once, to get a working result in place and checked first. At the limit the model call or command in flight is stopped and the run ends with status `timeout`. |
| `--max-budget-usd <usd>` | | A spend ceiling for the run, in USD (default none; in ACP, each session's unless its client sets one, see [ACP](#acp)). Before each model request, a compaction's summary too, the run's cost so far plus the most that request could cost must stay within it. The most is the estimated prompt and a fifth more, priced as if none of it were cached (or all of it written to the cache, where that costs more), plus a reply as long as the limit (`--max-output-tokens`), at that hour's price. Otherwise the run stops before the request, with status `max_budget` (exit code 1). So the total never passes the ceiling, at the cost of stopping a little early. After each tool result the model is told what it has spent, and to finish soon once most of it is spent or there's room for one more request at most. A model with no known price is a usage error (`INVINCIBLE_AGENT_PRICE` gives one). A response that gives no usage ends the run with status `error`, since the ceiling can't be held. |
| `--json` | | JSON lines on stdout. |
| `--transcript <file>` | | A full JSONL transcript. |
| `--mcp-config <file>` | | MCP servers for the run (see [MCP servers in a headless run](#mcp-servers-in-a-headless-run)). Repeatable. |
| `--allow-outside` | | Let the file tools work outside the working directory (they refuse by default; `bash` is not limited). |
| `--pass-env <NAME>` | `INVINCIBLE_AGENT_PASS_ENV` (comma-separated) | Let commands see this variable. By default the shell never sees the key in use, any variable holding it, `INVINCIBLE_AGENT_*`, or any key variable the provider table knows (`DEEPSEEK_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, …). Repeatable. |
| `--context-window <tokens>` | | The model's context window. Default: known models, else 128,000. |
| `--max-output-tokens <n>` | | `max_tokens` of a reply. Default per model; lowered automatically if the endpoint refuses it. |
| `--temperature <t>` | | Sampling temperature (default: the endpoint's own). |
| `--thinking on\|off` | `INVINCIBLE_AGENT_THINKING` | The model's thinking. Chat Completions: DeepSeek's `thinking: {type: "enabled"\|"disabled"}`. Messages API: `{type: "adaptive"}` for Claude (`enabled` elsewhere), and to turn it off `{type: "disabled"}` (Claude Sonnet 5.5: `between_tools`). Default: the endpoint's own, so DeepSeek Flash thinks. With `off`, Flash cost about 20–40% less a trap on IA's traps, but solved 44 of 51 against 48 (9 Dec 2026), so thinking stays on by default. |
| `--effort <level>` | `INVINCIBLE_AGENT_EFFORT` | `low`, `medium`, `high`, `xhigh` or `max`: `output_config.effort` on the Messages API, `reasoning_effort` on Chat Completions (DeepSeek maps them to low, high and max). Default: the endpoint's own. |
| `--thinking-budget <tokens>` | `INVINCIBLE_AGENT_THINKING_BUDGET` | Messages API: think with this budget (`{type: "enabled", budget_tokens}`, at least 1024, below `max_tokens`), on the Claude models that take one: 4.6 (deprecated there) and the older ones, which think only with a budget. DeepSeek ignores a budget. |
| `--mode auto\|accept-edits\|ask\|plan` | `INVINCIBLE_AGENT_MODE` | ACP only: which actions ask the client's permission (default `auto`: none but destructive commands that reach past the folder; `plan`: only reading runs; see [ACP](#acp)). |

### Several models, and smart routing

`INVINCIBLE_AGENT_ROUTES` lists the models you have keys for, each at its own endpoint, in order: the everyday one
first, the strongest last. It takes the place of the variables that name one endpoint (the base URL, its key, its
price); an endpoint given by a flag is used alone.

```sh
export DEEPSEEK_API_KEY=... ANTHROPIC_API_KEY=...
export INVINCIBLE_AGENT_ROUTES='[
  {"model": "deepseek-flash", "baseUrl": "https://api.deepseek.com", "keyEnv": "DEEPSEEK_API_KEY"},
  {"model": "claude-sonnet-5-5", "baseUrl": "https://api.anthropic.com", "keyEnv": "ANTHROPIC_API_KEY"}
]'
invincible-agent -p "Make the failing test pass" --model auto               # smart routing (also without --model)
invincible-agent -p "Make the failing test pass" --model claude-sonnet-5-5  # that one, and no other
```

A route has `model` and `baseUrl`, and may have `keyEnv` (the **name** of the variable that holds its key, never the
key), `api` (`openai` or `anthropic`), `name` (the endpoint's, for a person), `price` (as `INVINCIBLE_AGENT_PRICE`) and
`id` (what `--model` picks it by; the model's id unless given, so two keys for one model need one). Every route's key is
hidden from commands. A route whose key isn't set is left out, with a note on stderr.

**Smart routing** (`--model auto`) changes the model for two reasons only, both facts rather than a guess at how hard
the task is:
- **A route can't serve:** its key is refused, out of credit or at its rate limit, or its endpoint is failing or can't be
  reached. After one more try the run goes on with the same model on another key if there is one, else the next stronger
  model, else a weaker one. What failed rests (1 to 10 minutes), for every session of the process.
- **The work is stuck:** a command failed three times, or `verify` twice, with other work in between; the same call gave
  the same result three times; every call failed for four turns; or the replies were empty or garbled twice. The run
  moves up to the next stronger model, and stays there. The next run starts on the everyday one again if this one
  finished, and no lower if it didn't.

In ACP, plan mode and `/review` start on the strongest. A run with images prefers a model that takes them, and under a
spend ceiling no route is taken whose next request could cross it. Each change is a `route` event, and a thought in ACP.
It costs the conversation's prompt cache, which is why there is none for less. What one endpoint sent for itself alone
(thinking, thought signatures) isn't sent to another. Not measured yet: whether routing solves more, or costs less, than
one model alone.

Reasoning settings are checked against the model before any call. A Claude model that would refuse one gets a usage
error saying what to do instead: a thinking budget on Claude 4.7 and later (they take `--effort`), thinking off on a
model that always thinks (Claude Opus 5.5, Fable), or an effort level the model doesn't have. Models the agent doesn't
know, newer Claude ones included, get the settings as given.

Tuning, by environment only: `INVINCIBLE_AGENT_FINAL_CHECK=off` (see below), `INVINCIBLE_AGENT_SYNTAX_CHECK=off` (no
syntax check after an edit, see below), `INVINCIBLE_AGENT_INSTRUCTIONS=off` (no
project instruction files, see below), `INVINCIBLE_AGENT_HISTORY_COPIES` (where a headless run keeps a copy of git
history it lost, `~/.local/state/invincible-agent/history`; `off` for none), `INVINCIBLE_AGENT_IMAGES=on|off|auto`
(whether `read` shows the model images, and, in ACP, the images attached to a prompt; `auto`, the default, is on for Claude's models on Anthropic's API and for
DeepSeek's `deepseek-flash`, which took images in tool results when probed, and off otherwise, since a model that
refuses images would fail the run), `INVINCIBLE_AGENT_BASH_TIMEOUT` (a command's default timeout, 120 s),
`INVINCIBLE_AGENT_RETRY_MAX_WAIT` (the longest single retry wait, 60 s), `INVINCIBLE_AGENT_RETRY_BUDGET` (all retry
waits of one model call, 600 s), `INVINCIBLE_AGENT_RETRY_ATTEMPTS` (10), `INVINCIBLE_AGENT_RETRY_BASE` (the first
backoff, 2 s), `INVINCIBLE_AGENT_STREAM_IDLE_TIMEOUT` (give up on a silent response, 300 s), and
`INVINCIBLE_AGENT_PRICE="input,output[,cache_read[,cache_write]]"` (USD per million tokens, for the cost estimate).
Without it, a known model's published price is used: DeepSeek's doubles in its peak hours, and Claude Haiku 5.5 bills a
request whose prompt is over 100K tokens (cache reads and writes included) on its higher card, $0.50 / $2.50.
In ACP mode, `INVINCIBLE_AGENT_SESSIONS` is where sessions are kept for `session/load` (`off` for nowhere), and
`INVINCIBLE_AGENT_SESSIONS_KEEP_DAYS` how long one not written to is kept (30 days; `0` forever).

**Blocked commands:** `INVINCIBLE_AGENT_BLOCK="git push,npm publish,rm"` names commands refused in every mode, headless
runs and ACP alike: the tool tells the model so, and it goes on without them. A rule is the words a command starts
with, once `sudo`, `env`, `nice`, `timeout`, `xargs` and the like, the program's folder, and git's own options are taken
off: `git push` blocks `sudo git -C repo push`, not `git log --grep push`. Rules hold inside `sh -c '…'`, `eval`,
`find -exec`, a heredoc fed to a shell, a terminal's command, and each line typed into a terminal. They guard against
mistakes, and are not a sandbox: a script written to a file and run, or a command put together at run time, gets past
them.

**Secrets:** credentials in what a tool returns (a command's output, a file read, a search, a terminal's screen, an MCP
tool's answer, an edit's diff) are masked before the model, the client, the transcript or a kept session sees them:
`[secret masked: GitHub token]`. That covers two kinds:
- the values the agent knows are secret: its API key, and those of the key variables it hides from commands;
- tokens of a well-known format: private key blocks (to the end of the text when their END line isn't shown, as with
  `head -n 5`), AWS access key ids and `aws_secret_access_key` values, GitHub, GitLab, Slack, Stripe live, Google,
  Anthropic, OpenAI-style `sk-…`, npm and PyPI tokens, and JSON web tokens.

What only looks random (a hash, a UUID, base64 data) and a plain password aren't recognized. Commands still run with
the real values, so a key can be moved with the shell (`cp key.txt …`) without the model seeing it. `write`, `edit` and
`apply_patch` refuse text holding `[secret masked:`, which would put the placeholder in a file in place of the real
value: the model is told to edit around that line. While secrets are masked, so does a command holding it (`bash`, a
terminal's command, a line typed into a terminal), which could write it through `sed -i`, a heredoc or a redirection.
`INVINCIBLE_AGENT_MASK_SECRETS=on|off` sets it; by default it is on in ACP and off in headless runs, where a task may
need to see a key it is given.

**Commits and pushes:** before `bash` runs a command that commits or pushes, what it could send out is searched for
the same two kinds of credential, masked or not. That covers `git commit` and `git push`, inside `sh -c '…'` or `eval`
too, in the folder the command line moves to with `cd` or `git -C`.
- **What could go out:**
  - for a commit, the changes since HEAD, staged or not, and the files git would add (not those it ignores);
  - for a push, only the commits it sends that no remote-tracking branch has.

  Only added lines count: a credential being taken out isn't going out.
- **What the check itself runs:** its own git calls run none of the programs the repository's config or attributes
  name. That covers filters (git-lfs's included, so a file is read as it is), diff drivers and textconv, an external
  diff, fsmonitor, hooks and signature checks. Submodules are left out.
- **What happens:**
  - **A headless run refuses** such a command. The model is told the file, the line, the commit and the kind, never
    the value, and how to take it out. `tool_errors_by` counts it as `bash:secret`.
  - **ACP asks each time,** in every mode, with no "allow all".
- **Not seen:** a commit or push made by a script, an alias, a terminal's command, or in a repository the same command
  line creates. It guards against mistakes, and is not a sandbox.

## The contract

Benchmarks and Invincible Wrangler rely on this; it changes only by adding.

**Exit codes:** `0` the agent finished believing the task is done; `1` it gave up or failed (turn or time limit,
the spend ceiling, an error the retries couldn't fix, a refusal, cancelled); `2` a usage error, found before any
model call.

**`--json` events**, one JSON object per line on stdout, each with a `type`; the last line is always `final`:

| `type` | Fields |
|---|---|
| `start` | `version`, `provider`, `model`, `base_url`, `family` (`anthropic`, `deepseek`, `gemini` or `other`: whose model profile the run uses; every family's is today's behaviour so far), `cwd`, `max_turns`, `timeout_s`, `max_budget_usd` (`null` for none), `context_window`, `reasoning` (`thinking`, `effort`, `budget_tokens`: what was asked, `null` where the endpoint's default applies), `instructions` (the project instruction files in the prompt, by path from `cwd`; ` (cut short)` after one that was), `instructions_skipped` (those neither read nor named, with why), `task` |
| `assistant` | `turn`, `text`, `reasoning`? |
| `tool_call` | `turn`, `id`, `name`, `args`, `repairs`? (what was repaired in the call, in words) |
| `tool_result` | `turn`, `id`, `name`, `is_error`, `exit_code`? (bash), `content` (what the model was told), `ms` |
| `usage` | `turn`, `model` (the one that answered), `input_tokens` (not cached), `cache_read_tokens`, `cache_write_tokens`, `output_tokens`, `reasoning_tokens`, `cost_usd` (null when the price isn't known) |
| `retry` | `turn`, `attempt`, `wait_ms`, `kind` (`rate_limit`, `server`, `network`, `stream`, `timeout`), `status`?, `reason` |
| `route` | smart routing only: `turn`, `route` (its id), `model`, `base_url`, `from` (the route before, `null` at the start), `cause` (`start`, `failure` or `trouble`), `context_window`, `message` |
| `notice` | `turn`, `kind`, `message`: compaction, a nudge, half the time limit used (`half_time`), each request of the done-gate (`final_check`), tool calls read from text, max_tokens lowered, background jobs left running, an MCP server left out (`mcp`), a destructive command run (`destructive`) … |
| `plan` | `turn`, `items` (`text`, `status`: `pending`, `in_progress`, `completed`) |
| `final` | `status` (`done`, `max_turns`, `max_budget`, `timeout`, `cancelled`, `error`, `refusal`), `exit_code`, `summary`, `error`?, `turns`, `usage`, `cost_usd`, `cost_source` (`table`, `env`, `provider` or `unknown`), `counters`, `tool_errors_by` (failed tool calls by tool and kind, most first: `bash:exit`, `bash:timeout`, `bash:shell_syntax`, `bash:command_not_found`, `bash:secret` (a commit or push refused for a credential), `edit:no_match`, `edit:ambiguous`, `read:not_found`, `apply_patch:no_match`, … and `other` for a failure no kind is given to), `checks` (the last `verify`: `passed`, and the requirements `failed` and `unchecked`; `current` when no file changed after it; `null` without one), `files_not_parsing` (the files the run left not parsing, as the syntax check after an edit last found them; `null` with `INVINCIBLE_AGENT_SYNTAX_CHECK=off`), `elapsed_ms`, `reasoning` (as in `start`) |

`counters` counts what went wrong and how it was handled: `tool_calls`, `tool_errors`, `tool_crashes`,
`json_repaired`, `args_as_object`, `text_tool_calls`, `names_repaired`, `editor_translated`, `args_repaired`,
`unknown_tools`, `bad_json`, `schema_errors`, `truncated_calls`, `retries`, `rate_limited`, `server_errors`,
`network_errors`, `stream_errors`, `empty_replies`, `garbled_replies`, `length_continuations`, `max_tokens_reduced`,
`stop_nudges`, `gate_rounds`, `verify_calls`, `repeated_calls`, `compactions`, `context_overflows`. And the way the model chose to change files, by
call: `edits_with_edit`, `edits_with_write`, `edits_with_patch` (`apply_patch`, `*** Begin Patch` format),
`edits_with_diff` (`apply_patch` with a unified diff) and `edits_with_patch_in_bash` (`apply_patch` typed into `bash`).
And `syntax_errors_after_edit`: the times an edit's result said a file it changed doesn't parse ("Syntax after edits",
below). And `reasoning_chars_replayed`: the reasoning sent back to a Chat Completions endpoint, in characters, summed over
requests. Reasoning that came as `reasoning_content` (DeepSeek's thinking mode, and others like it) goes back with every
assistant turn, tool calls or not, as DeepSeek's docs require when a request carries tools, so each request pays for
it again as input.
Fields a Chat Completions endpoint sends with a tool call, or with its reply, beyond what IA reads go back with them
unchanged too. Gemini's thought signatures are such fields: Gemini 4 refuses function calling (a 4xx) when they don't
come back.

**The transcript** (`--transcript`) has every event above plus `system` (the prompt and tools), `model_request` and
`model_response` (the model's text, reasoning and raw tool calls), each with `seq` and `t_ms`. Given the same model
replies and tool output, two transcripts differ only in `t_ms`, `ms` and `elapsed_ms`. It is written readable by its
owner only (mode 0600), since it holds command output and file contents.

**Project instructions:** the project's instruction files join the system prompt, as other coding agents read them:
`AGENTS.md`, or `CLAUDE.md` in a folder that has no `AGENTS.md`, from the repository's root (the nearest folder above
the working directory that holds `.git`; outside a repository, the working directory itself) down to the working
directory. The model is told to follow them unless the task says otherwise, each for its own folder and those below
it, the deeper winning. Those in the folders below the working directory are only named, for the model to read when it
works there: they may be a test fixture or someone else's code as easily as the project's rules. Dependency, build and
cache folders (`node_modules`, `vendor`, `dist`, `build`, `target`, dot-folders and the like) aren't searched, nor more
than 500 folders. A repository is untrusted: a file whose real path is outside it (a link to anywhere else) is neither
read nor named, and the `start` event says so. At most 32 KiB of them is read, no more of any file than that: the file
that doesn't fit is cut short at a line's end, and those after it are named for the model to read. ACP sessions read
them from their own folder. `INVINCIBLE_AGENT_INSTRUCTIONS=off` reads none; with none read or named, the prompt is
exactly as it was without them.

**The done-gate:** when a headless run that used tools first means to finish, the model is given the task again and
asked to list its checkable requirements (every file or path it names, every output and its format, every command that
must succeed, every constraint) and pass each, with a shell command that exits 0 only if it holds, to `verify`.
`verify` runs each command as `bash` would and reports it passed or failed by its exit code. A command that can't fail
(`true`, `exit 0`, an `echo` on its own) counts as unchecked. The model is asked to check as the task's checker will:
the task's exact wording, the limits it states kept (a size, a count, a time: not traded for another reading of the
task), its outputs read back as a program would parse them, fresh inputs when the checker may bring its own, defaults
left alone, nothing retyped by hand. The request first names what the agent knows for certain: the
absolute paths the task names that don't exist (an output never written) and the background jobs still running (a test
run left going can spoil the checker's own). Not a path that a command the task shows writes (after `-o`, `--output`
or `>`): that command makes it, and the note says to leave a build's output to the task's own commands. The note when
little budget is left names them too.
The run may end once a `verify` made after that request, and after the last file change, passed every check. Until then
the gate asks again, saying what's missing: no `verify` yet, files changed since the last one, or checks that failed or
checked nothing. After three requests it lets the run end anyway, and `final`'s `checks` says what the last `verify`
found. It is skipped with under two minutes or three turns left, and `INVINCIBLE_AGENT_FINAL_CHECK=off` turns it off.

**Background processes** started with `run_in_background` outlive a headless run (a server the task asked for must
still be up when the task is checked); a `notice` of kind `background_jobs` lists them before `final`. A command run in
the foreground with a timeout over 2 minutes that is still running after 2 minutes goes on as a background job (the
call returns its output so far and the job's id, and its timeout still applies), so one command can't hold up the run;
it is stopped when the run ends, as a foreground command would be. When a background job ends, the last tool result of
that turn says so once (its exit code, how long it ran, its last lines), unless `bash_output`, `bash_kill` or its start
already showed it ending; the model needn't poll to find out.

### MCP servers in a headless run

`--mcp-config <file>` (repeatable) names MCP servers in the shape other agents read:

```json
{
  "mcpServers": {
    "calc": { "command": "node", "args": ["calc-server.js"], "env": { "CALC_MODE": "exact" } },
    "issues": { "type": "http", "url": "https://mcp.example.com/mcp", "headers": { "Authorization": "Bearer ${ISSUES_TOKEN}" } }
  }
}
```

`type` may be left out: a server with a `url` is HTTP (Streamable HTTP), any other is stdio. `${NAME}` (or
`${NAME:-default}`) in a command, an argument, a URL, or an env or header value takes that environment variable's
value, so a token can stay out of the file; one that isn't set is a usage error. The servers start before the run,
within its `--timeout`, and stop after it. Their tools join the run's as `mcp__<server>__<tool>`, and their
`instructions` join the system prompt. A stdio server runs in the working directory, and its environment is the
agent's, less the keys the shell doesn't see, plus its `env`. One that can't start, or uses the older SSE transport,
is left out, with a `notice` of kind `mcp`, and the run goes on. A file that can't be read or used, or a server
named twice, is a usage error (exit code 2) that never shows a value from the file.

## ACP

`initialize`, `session/new`, `session/load`, `session/resume`, `session/list`, `session/delete`, `session/prompt` (several per session:
the conversation carries on), `session/cancel`, `session/set_mode`, `session/set_config_option` and `session/close`. While a prompt runs the agent sends `session/update` with
`agent_message_chunk` and `agent_thought_chunk` as the model streams, `tool_call` and `tool_call_update` (edits carry a
diff; a command's output is in its `rawOutput` too, as `output`), and `plan`. After each model request it sends `usage_update`: `used`, the tokens in context (that request's
prompt and reply), `size`, the context window, and `cost`, what the session has cost so far in USD (left out when the
model's price isn't known; `INVINCIBLE_AGENT_PRICE` gives one). Its `_meta["invincible-agent/request"]` gives that request's
own usage: the `model` that answered it and when (`at`, ISO UTC), `input_tokens` (not cached), `cache_read_tokens`,
`cache_write_tokens`, `output_tokens`, `reasoning_tokens` and `cost_usd`, so a cost can be checked against the tokens it
came from, at that model's price at that hour.
**Sign-in:** Invincible-agent has no sign-in of its own. It reads its model, endpoint and API key from its
environment, and `initialize` advertises what to set as `authMethods`:
- `environment`, an `agent` method. `authenticate` with it signs in to nothing: it checks what the agent needs is set and
  answers `{}`, or -32000 (Authentication required) naming what is missing in `data.missing`. What it needs: the model,
  the base URL a model needs, and the key for its endpoint (a server on this machine needs none). Set them, and start
  the agent again. With a key file, the key is there while the file holds one, for any endpoint, and a method's key
  variable isn't asked for; while it holds none, `INVINCIBLE_AGENT_API_KEY_FILE` is named, and putting the key in the
  file is enough, with no restart.
- `env_var` methods, one per kind of endpoint, for clients that ask for variables by name:

| Method | Variables |
|---|---|
| `deepseek` | `INVINCIBLE_AGENT_BASE_URL` (`https://api.deepseek.com`), `DEEPSEEK_API_KEY` |
| `anthropic` | `ANTHROPIC_API_KEY` |
| `gemini` | `INVINCIBLE_AGENT_BASE_URL` (`https://generativelanguage.googleapis.com/v1beta/openai`), `GEMINI_API_KEY` |
| `openai-compatible` | `INVINCIBLE_AGENT_BASE_URL`, `INVINCIBLE_AGENT_API_KEY` (the key itself, for any endpoint) |

Each also needs `INVINCIBLE_AGENT_MODEL`. Without it the agent still starts and answers `initialize`. `session/new`,
`session/load` and `session/resume` then answer -32000 naming `INVINCIBLE_AGENT_MODEL`, or the base URL the model needs,
and so does `authenticate`. ACP dropped `env_var` methods on 2026-07-27, and its SDKs read one as an `agent` method.
Sent to `authenticate`, their ids get the same check, naming their own variables too.
**Models:** `session/new`, `session/load` and `session/resume` answer with a config option `model` (category `model`, a select of the
models `--models` names, the configured one first; that one alone without `--models`), and `session/set_config_option`
switches a session to another of them between prompts: the same endpoint and key, the new model's window, output limit
and price (as known, unless `--context-window` or `--max-output-tokens` set them for all), and its thinking blocks
dropped where the new endpoint binds them. A model whose reasoning settings don't suit is refused, saying why. The
choice is kept with the session, and a loaded one goes on with it while it is still offered. With
`INVINCIBLE_AGENT_ROUTES` the select has every route, by its id, and `auto`: smart routing (see [Several models, and
smart routing](#several-models-and-smart-routing)), the start when there are two or more, and still offered with one. A
route the client picks is the only one that session uses, whatever fails. Under `auto` a prompt's reply says what it
cost in USD, in `_meta["invincible-agent/costUsd"]`, since a client can't tell which models its tokens went to (left out
when a price isn't known).
**Spend ceiling:** a client sets a session's ceiling in USD with `_meta["invincible-agent/maxBudgetUsd"]` on
`session/new`, `session/load` or `session/resume`; `initialize` says the agent holds one with
`agentCapabilities._meta["invincible-agent/maxBudgetUsd"]: true`. Without one, the session takes `--max-budget-usd`, if given. Each
prompt then holds to what is left of it, by the headless rule: no model request starts, a compaction's summary
included, whose worst case could take the session past the ceiling. A prompt stopped that way ends with one
`agent_message_chunk` naming the ceiling and the session's spend, and stop reason `max_turn_requests`. The session
stays usable: a later prompt can carry a raised ceiling in the same `_meta` key. `/compact` is refused when its summary
could cost more than what is left. Under a ceiling, every `usage_update`'s `_meta["invincible-agent/budget"]` gives
`{maxBudgetUsd, spentUsd}` (`spentUsd` null when the session's cost isn't known, which leaves nothing to spend). A
ceiling that isn't a number above 0 is refused with "Invalid params".
**Slash commands:** a session offers `/compact`, `/init` and `/review` with `available_commands_update`, just after
`session/new` answers (and before `session/load` or `session/resume` does). A prompt whose first text starts with one
runs it, the rest of that text being its input; any other text starting with `/` is an ordinary prompt. `/compact`
compacts the conversation now, between prompts: what came before the model's last reply becomes one message (the
requests, and the model's summary of the rest, keeping what the input names), and the reply stays as it was, so the
next prompt follows it as usual. The agent replies with what it came to, and a `usage_update` gives the context's
size after it (estimated, until the next model request gives it). A summary that fails leaves the conversation as it
was. `/init` asks the model to write an AGENTS.md at the repository's root from what it finds there (or improve the
one there), and `/review` to review the changes not committed yet (or the branch's commits, or what the input names)
and report what it finds, changing nothing. The client is shown the prompt as typed; the model is given the request
written out.
Modes: `auto` (the default) asks only before a destructive command that reaches past the session's folder (below);
`accept-edits` asks before commands, except those that only read inside the folder; `ask` asks before edits
and commands, through `session/request_permission` (Allow, Allow all of that kind for the session, Reject).
`plan` runs only reading: file reads, searches, and commands that only read.
- **Refused without a question:** edits, other commands, and MCP tools not marked read-only.
- **What the model is told:** each request starts with a note that it is planning and should reply with a plan.
- **The approval:** the user switches the mode to have the plan carried out. A command
only reads when each of its programs is a known reader (`ls`, `cat`, `head`, `grep`, `rg`, `find`, `wc`, `diff`, `jq`
and the like) with no option that writes or runs something (`find -exec`, `sort -o`, `rg --pre`), and the line has no
substitution, variable, redirection to a file or background job; every path it names, links followed and from every
folder a `cd` along the line may leave it in, must be inside the folder. A command that would read through a link that
leads outside asks too: one a glob matches (`cat *`), or, when it follows links (`grep -R`, `diff -r`), any in the
session's folder. Anything it can't judge asks. That includes a glob some file name could turn into an option or an
output (`sort *`, `rg TODO *`; `./*` doesn't ask). Git asks too: a repository's own config can make even `git status`
run a command.

Destructive commands ask each time, with Allow or Reject but no option to allow all of them, and don't run if the
client can't be asked. `auto` asks only before those that reach past the session's folder:
- a remote's history rewritten or deleted: `git push --force` (`-f`, `--force-with-lease`, `+ref`), `git push
  --delete` (`:ref`);
- `rm -r` or `find -delete` with a target outside the folder, or (`rm -r`) the folder itself, `~` or `/`, judged links
  followed and from every folder a `cd` along the line may leave it in; a target with a variable or a substitution
  counts as outside, and so do the targets `xargs` passes and those of a `find -execdir`, `-ok` or `-okdir`
  command (`{}` in `find -exec` is a path under find's starting points);
- a file outside the folder removed or written: `rm` (a plain `rm` inside the folder isn't destructive), `dd of=`;
- a disk written or wiped, or the machine stopped: `dd` to a device, `mkfs`, `shred`, `wipefs`, `fdisk`, `parted`,
  `shutdown`, `reboot`, `systemctl reboot`, `poweroff`, `halt`, `kexec`, `suspend` or `hibernate`, `init 0` or `6`;
- the repository's own history rewritten or pruned, though in the folder: `git filter-branch`, `git filter-repo`,
  `git reflog expire` or `delete`, `git gc --prune=now` or `--prune=all`, `git prune`, `git update-ref -d` (not a dry
  run). Old commits stay recoverable until they are pruned, and then they are gone.

Other writes outside the folder (`mv`, `cp`, a redirection) aren't counted as destructive.

In the folder, `auto` runs destructive commands without asking: `rm -r` and `find -delete` inside it, `git reset --hard`,
`git clean -f`, `git checkout --` or `.`, `git restore` of the files, `git stash drop` or `clear`, `git branch -D`.
`accept-edits` and `ask` ask before all of them. They are found inside `sudo`, `xargs`, `sh -c`, `eval` and
`find -exec` too. Each one run, asked about or not, leaves a line in the record: a `notice` of kind `destructive`,
shown in ACP as a thought ("Destructive (rm -r, in the working folder): rm -rf build"). Headless runs have nobody to
ask, so they run all of them, each with its notice; a block rule (below) can refuse them there. The commands above that
rewrite or prune git history are refused there, though, every time, in a script too, unless the task asks for the
history to change: then they are refused once, and the same command run again goes through. Other ways to the history
(inline Perl or Node, `find -delete`, `mv`) aren't caught, but what goes that way can be got back: a headless run copies
the history of the repository it works in, and of those up to three folders below, before it starts (within 5 seconds
and 500 MB), and keeps the copy if any was lost. A `history_copy` notice says what went and where the copy is:
`cp -Rn <copy>/objects <repository>/.git/` puts every commit back, by the ids in its `reflogs.txt`. It still
holds what was removed, a secret too, so delete it once you don't need it (a later run does after 30 days). Refused once is also, whatever the task says,
an `rm -r` of a whole repository that was there before the run. (Counted in `tool_errors_by` as `bash:history`.) A
session's mode is
set by `--mode`, by `_meta.mode` on `session/new`, or by `session/set_mode`. A file tool reaching
outside the session's folder always asks, unless `--allow-outside`. Images attached to a prompt (`promptCapabilities.image`, offered where the model is shown images) reach the model
before the prompt's text, within the read tool's formats and limits (PNG, JPEG, GIF or WebP; 3.75 MB; 2576 pixels a
side); one it can't be shown is a note in the text saying why. When the client offers `fs.readTextFile` and
`fs.writeTextFile`, the file tools read and write through it (so an editor sees its unsaved buffers). Told to stop
(`SIGTERM`, `SIGINT` or `SIGHUP`), the agent stops every session as when the client goes (its commands, background
jobs, terminals and MCP servers, and what those started), then exits 0. A second signal, or a stop that takes more
than 5 s, exits at once.

The MCP servers `session/new` names are started with the session (all at once) and stopped with it: stdio servers,
HTTP ones (Streamable HTTP), and, with `--mcp-over-acp`, the client's own over the ACP connection (`"type": "acp"`,
the ACP RFD "MCP-over-ACP": each request an `mcp/message` to the client, with no MCP handshake). `initialize`
advertises `mcpCapabilities: {http: true, sse: false, acp: false}`, or `acp: true` with that option, so the older SSE
transport is left out. MCP-over-ACP is off by default because T3 Code speaks another draft of it (`mcp/connect`, then
`mcp/message` by `connectionId`) and would lose its own server to an agent that advertised it. Their tools join the session's own as `mcp__<server>__<tool>`, and a server's
`instructions` join the system prompt. A tool the server doesn't mark read-only asks permission in the modes that
ask before commands. A stdio server gets the agent's environment without the keys the shell doesn't see, plus the
variables the client gives it. A server that can't start (or uses SSE) is left out, and the client hears so at the
first prompt. A stdio server runs in a process group of its own, and stopping it (or its exiting) stops what it
started too. One message from a server (a stdio line, an HTTP reply, one event of a stream) may take at most 32 MB:
one that runs past that fails the server's connection. An HTTP server's redirect isn't followed, as it would take
the request's headers along. Error messages show a server's URL without its query, fragment or credentials, where a
token can sit. A request that times out or is cancelled stops reading the stream its reply would have come on.

**What MCP tools cost:** every tool's definition goes with every request. Invincible Wrangler's bridge (81 tools,
62,782 bytes of definitions) added 18,603 tokens to each deepseek-flash request, measured on 2026-12-06: 2,937 prompt
tokens without it, 21,540 with it, for the same one-line message. At the off-peak price that is $0.0028 on a session's
first request, then $0.000056 a request once the prefix is cached: $0.003 to $0.008 for a session of 10 to 100
requests. Tools aren't loaded on demand: a load would change the tool list, which comes before the conversation, so the
next request would read the whole history again uncached (about $0.0075 at 50K tokens), more than a session saves.

Sessions are kept on disk, so a client can load one later with `session/load` (`initialize` says `loadSession:
true`). Loading one shows the client the conversation again: the user's prompts, the replies, the tool calls with
their results and the plan, as `session/update`s, then a `usage_update` with the session's total so far, and its
commands, before the answer. The model then carries on from it, and the cost from that total (unknown for a session an older version kept).
`session/resume` opens one again in the same way without showing the conversation (the client already has it): only
the `usage_update` and the commands. It takes a session that is already open, in the same folder, as it is.
Its thinking blocks are left out, since the model reading the history now may not be the one that wrote it. A session loads in
its own folder only, and not while it is open. Each session is one file, written after every prompt, readable by its
owner only (mode 0600, in a 0700 folder): it holds command output and file contents, and its `usage` holds every
model request's own usage (`requests`, as in `usage_update`'s `_meta`; from this version on), the series a total can be
recomputed from. It is also written, each time atomically, as a prompt's tool calls start and as each one ends.

So an agent stopped in the middle of a prompt (killed, out of memory, a machine restarting) loses no finished work.
The session loads from there: the calls done with their results, and one that hadn't ended marked interrupted (its
effect unknown). The client is told the last prompt was interrupted, and the next prompt tells the model too, before
its request. The folder is
`INVINCIBLE_AGENT_SESSIONS`, by default `$XDG_STATE_HOME/invincible-agent/sessions` (`~/.local/state/…`). With
`INVINCIBLE_AGENT_SESSIONS=off` none are kept, and `session/load`, `session/resume`, `session/list` and
`session/delete` aren't offered.

`session/list` gives the kept sessions, the latest first (by folder, when the client asks for one), titled with their
first request, in pages of 100. `session/delete` removes one; an open one is closed first. When the agent starts it
removes the sessions not written to in 30 days: `INVINCIBLE_AGENT_SESSIONS_KEEP_DAYS` sets the days, and `0` keeps
them forever. It also tightens an existing sessions folder to 0700 (creating one already does). It does both only in a
folder that is the agent's own: yours, not shared (a sticky folder like `/tmp`), and holding only session files. A
session file it removes must be yours too. Otherwise it leaves the folder and its files as they are, and says so on
stderr.

## How it keeps going

What it does about the ways open models fail, each counted in `counters`:

- **Tool calls repaired:** arguments that are invalid JSON (trailing commas, single quotes, unquoted keys, raw
  newlines, an unescaped quote, a missing closing brace), arguments sent as an object, a bare value, a command given
  as a list, a timeout in milliseconds; other agents' names for a tool or a parameter (`str_replace`, `file_path`,
  `TodoWrite`), and the `str_replace_editor` tool. `apply_patch <<'EOF' … EOF` typed into `bash`, as models trained
  on Codex-style edits run it, is applied by the agent (there is no such program). What can't be repaired gets a
  precise error (what was wrong, what the tool takes) so the model corrects itself. A call cut off by the output limit
  is never run half-written.
- **Tool calls written as text** are read: `<tool_call>` (Hermes, Qwen), Qwen3-Coder's `<function=…>`, GLM's
  `<arg_key>`, `<invoke>` XML, Kimi's and DeepSeek's tool-call tokens, Mistral's `[TOOL_CALLS]`, JSON blocks.
- **Retries** on 429, 5xx, dropped and stalled streams, with exponential backoff and jitter. `Retry-After` is honored
  but each wait is capped (60 s) and so is the total (10 min); then the run fails with a clear error instead of
  stalling.
- **Odd replies:** a reply cut off by the output limit is continued; an empty or garbled one is retried, then nudged;
  a `max_tokens` the endpoint refuses is lowered to what it allows.
- **Syntax after edits:** when `write`, `edit` or `apply_patch` changes a Python, JSON, JavaScript or shell file, the
  file is parsed, not run. The parsers: `python3`'s `compile()`, `JSON.parse`, `node --check`, and `bash -n` or `sh -n`
  as its first line says.
  - **What the result says:** when the call left the file not parsing, with the line. It says so again while the file
    still doesn't parse, and says when it parses again.
  - **What isn't blamed on the call:** a file that didn't parse before it, such as a template, JSX in a `.js` file or
    another dialect.
  - **What isn't checked:** a new `.js` file, `tsconfig.json`-style files with comments, and other languages.
  - **At the end:** `final`'s `files_not_parsing` lists the files the run left not parsing.
  - **Turning it off:** `INVINCIBLE_AGENT_SYNTAX_CHECK=off`. Then nothing is parsed, and `files_not_parsing` is
    `null`.
- **No early stop:** a model that stops with plan steps open, or with changed files it never ran anything to check,
  is asked to finish or say why it can't (twice at most, and only after more work).
- **Budget:** every tool result ends with the turns and time left.
- **Loops:** the same call with the same result three times in a row is pointed out.
- **Context:** tool output is cut to its head and tail before it enters the history (16,000 characters for a command,
  40,000 for other tools); the whole output is then kept in a file in the session's scratch folder, which the message
  names and the file tools read without asking. Near the window, old outputs are dropped, then the model summarizes the
  older turns (the task, the plan, decisions, files, the last errors).
  - **How the summary is asked for:** at the end of the conversation itself, as the request before sent it (with the
    old outputs still in it), so the endpoint's cache of that prefix serves most of the request.
  - **When it can't be:** the conversation no longer fits, the spend ceiling is too close, or the model calls a tool
    or fails there. Then a separate request summarizes the older turns, each cut to fit.
  - **The requests** (the task, the user's follow-ups) are kept whole up to 16,000 characters each, in that request
    and in the requests the compacted history quotes; a longer one keeps its head and tail.
  - **An earlier summary** is kept whole. When the separate request is over its bound, the turns after the summary
    are cut first, and the summary only when it alone is over the bound.
  - **After a compaction,** the history names the files changed so far with the file tools (30 at most, then a
    count), to be read again before an edit.
- **The shell:** each command runs in its own process group with its output in a file, so a timeout kills everything
  it started while the shell's state (directory, variables, functions, aliases) carries on; no command can wait on
  input, a pager or an editor; a command that floods its output is stopped before it fills the disk. A command that
  isn't found (exit code 127) gets a hint: the close names on the shell's PATH (another version, a known other name, a
  typo away), the package that provides it where the system can say offline (Debian's and Ubuntu's
  `command-not-found`), and the package managers present.

## Interactive programs

Some programs need a terminal: a REPL, an editor or other full-screen program, ssh or an installer that asks for a
password or a confirmation, a VM's console. bash can't run them (its commands have no terminal and no input), so the
agent has three more tools:

- `terminal_start {command, rows, cols}` starts the program in a real pseudo-terminal (40×120 by default), in bash's
  directory and with bash's exported variables, and returns an id (`term1`) and the screen.
- `terminal_send {id, input, wait_for, wait_seconds}` types `input` and returns the screen once the output settles,
  or as soon as `wait_for` appears (the text as written, or a regular expression; after keystrokes, only what they
  produced counts, not a prompt already on the screen), or after `wait_seconds`. A newline is Enter; other keys go
  in angle brackets: `<Enter>`, `<Tab>`, `<Esc>`, `<Up>`, `<C-c>`, `<M-x>`, `<F5>` … A tmux send-keys list
  (`["ls", "Enter"]`, as Terminus sends) works too. With no input it just looks again.
- `terminal_close {id}` stops it and everything in it. Terminals close when the run ends (a service that must stay
  up belongs in `bash` with `run_in_background`).

What it returns is the screen as a person would see it: a small VT100/xterm emulator turns the program's output into
text (cursor moves, erasing, scroll regions, the alternate screen, line drawing), with the lines that scrolled off
since the last look. The pseudo-terminal comes from what the system already has, with no native module: util-linux
`script` (every Debian and Ubuntu image has it), BSD `script` on macOS, or python3's `pty` module.

## Develop

```sh
npm install
npm run check       # the gate CI runs: build, lint, format check, typecheck, tests
npm test            # node:test, no network: a local fake model streams scripted replies
npm run typecheck   # tsc --noEmit, strict
npm run build       # dist/, the published bin
node src/cli.ts -p "…" …   # run from source (Node 22.18 or later strips the types)
```

`AGENTS.md` has the rest: one test, the packed artifact, the bench's tests, and the rules for changes.

## Budgets

What a run may cost and how long it may take, how each is measured, and where it stands. The numbers are DeepSeek
Flash's on Terminal-Bench 2, a development set (above). Held-out numbers come with the head-to-head's report.

- **Cost per pass:** a run's cost at the provider's list price (`bench/prices.json`, at the off-peak basis), over the
  tasks passed. It comes from the rig's scorecards and `bench/ia_readout.py`.
  - 0.1.0: $2.85 for 73 of 89 tasks on 6 Dec, $0.039 a pass ([results](bench/results/index.md)).
  - 0.3.0: $0.0293 a pass on 15 tasks × 3, 9 Dec.
- **Wall time per task:** the agent's own seconds per trial (`agent_sec` in the scorecards). On 6 Dec the median trial
  took 206 s and the 90th percentile 992 s, and the longest took an hour (3,600 s).
  - **The hard limit** is each task's own time limit. Invincible-agent gets it as `--timeout` (less a minute's margin)
    and paces its turns to it.
- **Spend limits that are enforced:**
  - **Per run:** `--max-budget-usd`, checked before every model request.
  - **The rig's:** `--run-cap-usd` per trap run and `BATCH_CAP` per traps batch ($5 by default) (`bench/traps`), and
    `INVBENCH_JOB_CAP_USD` per job ($40 by default) (`bench/README.md`).
- **How a change is judged so far:** on the traps A/B against an A/A run.
  - **Successes come first.** Fix 4 and thinking off were both turned down for fewer successes, although thinking off
    cost 20–40% less a trap.
  - **Then cost per pass.**

  [ADR 0002](docs/adr/0002-the-done-gate.md)

## Status

0.3.0, December 2026: the CLI, both providers, the tools, the loop with its done-gate, and ACP.
- **Testing:** unit and end-to-end tests against a scripted model, and the packed artifact tested as installed.
- **Benchmark runs:** they are in [bench/results](bench/results/index.md), every run, lost ones included, with per-task
  tables: Terminal-Bench 2 across seven harnesses on one model, and the oracle checks of Terminal-Bench 2 and SWE-bench Verified.
- **The head-to-head on held-out tasks** comes next ([ADR 0003](docs/adr/0003-held-out-splits-and-claims.md)).

## License

[Apache-2.0](LICENSE).
