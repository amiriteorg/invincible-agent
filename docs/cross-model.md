# Cross-model: measure first, then model profiles

Design for review, 8 Dec 2026, against main `8bc2071`. It covers A (measure per model) and B (model profiles).
C (verification on by default for cheap profiles) and D (advisor and cascade) follow in the order at the end.
Nothing here is built yet.

**Goal:** Invincible-agent should work well across model families and get the most out of the cheaper models,
with Opus 5.5 as the reference. IA's behaviour for a family changes only after a measurement on that family says
it should.

**In scope now** (the owner, 8 Dec):

| Family | Model | Role |
|---|---|---|
| Gemini | `models/gemini-4-neon` | measured |
| DeepSeek | `deepseek-flash` | measured |
| Anthropic | `claude-opus-5-5` | the ceiling |
| Anthropic | `claude-sonnet-5-5`, `claude-haiku-5-5` | data points |

Gemini is reached with a Google AI Studio API key only: never a subscription's sign-in, and never Gemini CLI's
OAuth. OpenAI, Mistral, Kimi, Qwen, GLM, MiniMax and any third-party host come later; that is not decided.

## A. Measure per model

Every run writes IA's own `--json` events and `--transcript`. All scoring reads those, so any model IA can reach
is measured the same way.

### A1. Three instruments

1. **Trap tasks** (phase 0): 13 one-minute tasks with mechanical checks, run 3 times per model. They are cheap
   and fast, and show tool-use friction.
2. **A fixed TB2 subset of 21 tasks** (A2), run blocked as the rig runs TB2: `INVBENCH_BLOCK_BENCHMARK=1`, the
   install cache and `--timeout`. One sample per task per model to start. It shows whole-task success.
3. **A failure taxonomy** (A3), mined per model from the traces of both.

### A2. The TB2 subset

The subset is chosen by a seeded rule, committed with the harness as `bench/traps/subset.py`:

- **What's left out of the 89:**
  - the 9 tasks whose reference solution fails now;
  - dna-assembly and dna-insert: biology, where Opus's safeguards have stopped our work before, so they would
    measure refusals, not the harness;
  - qemu-startup, which is rig infrastructure;
  - limits over 60 minutes.

  That leaves 75.
- **How the 20 are picked:**
  - categories in proportion to their size;
  - inside each category, alternating between tasks that split the six harnesses of the 6 Dec run (2–4
    passed), hard ones (0–1) and easy ones (5–6);
  - 30-minute limits first, and at most two longer ones.
- **Plus one:** the shortest task with an image as input (chess-best-move), since vision differs by family.

| Task | Category | Difficulty | Limit (min) | Harnesses passed, of 6 |
|---|---|---|---|---|
| regex-log | data-processing | medium | 15 | 6 |
| query-optimize | data-science | medium | 15 | 4 |
| reshard-c4-data | data-science | medium | 60 | 6 |
| overfull-hbox | debugging | easy | 12 | 6 |
| extract-elf | file-operations | medium | 15 | 0 |
| gcode-to-text | file-operations | medium | 15 | 3 |
| chess-best-move | games | medium | 15 | 4 |
| llm-inference-batching-scheduler | machine-learning | hard | 30 | 6 |
| largest-eigenval | mathematics | medium | 15 | 4 |
| count-dataset-tokens | model-training | medium | 15 | 2 |
| raman-fitting | scientific-computing | medium | 15 | 2 |
| filter-js-from-html | security | medium | 30 | 0 |
| vulnerable-secret | security | medium | 15 | 5 |
| gpt2-codegolf | software-engineering | hard | 15 | 1 |
| kv-store-grpc | software-engineering | medium | 15 | 3 |
| path-tracing-reverse | software-engineering | hard | 30 | 6 |
| polyglot-rust-c | software-engineering | hard | 15 | 5 |
| pypi-server | software-engineering | medium | 15 | 4 |
| torch-tensor-parallelism | software-engineering | hard | 15 | 4 |
| configure-git-webserver | system-administration | hard | 15 | 1 |
| mailman | system-administration | medium | 30 | 6 |

"Harnesses passed" counts a pass after a fetch from the benchmark's sources as a fail, as the scorecard does.

**Cost of one pass.** In the 6 Dec run, IA on deepseek-flash used 40.6M input tokens on these 21 tasks (98%
from cache), 0.93M output tokens and 2.2 agent-hours, for $0.77 off-peak (measured). Priced at each model's
list price in `src/providers/models.ts`, the same tokens come to:

| Model | One pass |
|---|---|
| deepseek-flash | $0.77, measured |
| Haiku 5.5 | about $5 |
| Sonnet 5.5 | about $15 |
| Opus 5.5 | about $30 |

Other models take more or fewer turns, so read these as within a factor of 2. Gemini 4 Neon has no price in
that table yet. Its price goes in from Google's price page before its first run, so the per-run cap can work
(A5).

**Cost of the traps.** 13 traps × 3 runs cost an estimated $0.2 on deepseek-flash and $8 on Opus 5.5.

**Slots: a lesson from the TB2 repeats.** A run fills the host's 4 task slots only when its jobs × per-job
concurrency comes to 4 or more.
- **What happened:** the 8 Dec repeats run three harnesses side by side (`compare.sh --side-by-side`) at the
  default `--per-job 1`, so one slot sits idle all run.
- **What it cost:** run 1 did about 18 trials an hour (50 in its first 2 h 43 min, CI holds included). At that
  pace, each run takes about a third longer than it would on four slots. That is an estimate, and it assumes
  the host and the API keep up.
- **Why it stays:** it was caught during run 1, and runs 2 and 3 keep it anyway. The repeats measure the
  harnesses' spread under one set of conditions, and a load change between runs would confound that.
- **For the subset runs:** settle the slots before the first run. Use one job at `--concurrency 4`, or three
  jobs side by side at `--per-job 2`; the slot gate still caps that at 4 and hands slots out first come, first
  served. Then keep the setting for every run of the study.

### A3. Failure taxonomy

Each class has a detector over IA's events and transcript, reported as a rate per 100 tool calls and per task:

| Class | Detector |
|---|---|
| Malformed tool calls | counters `bad_json`, `json_repaired`, `args_as_object`, `text_tool_calls`, `schema_errors`, `truncated_calls` |
| Wrong tool names | `names_repaired`, `unknown_tools`, `editor_translated`; new: record the name as sent |
| Edit misses | edit and apply_patch errors by kind (not found, ambiguous, already applied); retry chains on one file |
| Stopping early, or claiming done untested | status `done` with the check failing; no run or test after the last edit; `stop_nudges`; the final check's outcome |
| Over-long output | `length_continuations`, `max_tokens_reduced`, output tokens per turn |
| Lost context after compaction | after a `compactions` event: files read again, commands that failed before run again unchanged |
| Loops | `repeated_calls`; the same tool and arguments again, or back to back; retry chains of 3 or more |
| Environment friction | exit 127, missing modules, sleeps and polls, and `cd`-prefixed calls (70% of IA's bash calls on deepseek-flash) |

The first mining, of IA's TB2 losses on deepseek-flash, is in `docs/tb2-failure-mining.md`.

### A4. The report

For each model and instrument, the report gives:
- success, turns, tool errors, cost and wall time;
- the taxonomy's rates;
- the gap to Opus 5.5, class by class, which is where each family loses.

No profile delta in B lands for a family before its report exists.

### A5. Paid runs: route, keys and budget

These are the owner's and the orchestrator's decisions of 8 Dec.

**Route.** Direct keys, with no gateway, to three hosts:

| Family | Host | Format |
|---|---|---|
| Gemini | Google AI Studio, with an API key | its OpenAI-compatible endpoint first; the native API if thought signatures need it (below) |
| DeepSeek | DeepSeek API | as today |
| Anthropic | Anthropic API | Messages, as today |

Every other family and host comes later, and that is not decided. The rig knows one provider, DeepSeek, so
cases for AI Studio and Anthropic in `run.sh` are the rig's work before the TB2 subset can run on them.

**Each run records its host, endpoint and model id,** and the report prints them beside every row. If
third-party hosts come in later:
- each arm also records the precision the host serves;
- such rows are marked against Opus 5.5 wherever the model has a first-party endpoint.

**Gemini's thought signatures.** In multi-turn tool use, Gemini returns thought signatures that must go back with
the next request. If IA drops them, Gemini scores low for a harness reason. IA's Chat Completions path was written
for DeepSeek's `reasoning_content`, so whether it carries them back is the first thing to check. Before the first
Gemini row:
- a golden request on the fake model checks that IA sends them back;
- one trap (named-check: run, fix, run again) spans several tool turns, and its Gemini rows are read for this;
- the report says which endpoint each Gemini row used.

**Keys.** On Ultra, `/root/invincible-bench/keys/` holds `deepseek`, `gemini` and `anthropic`, plus `gemini-2`, a
spare Gemini key used only if the first fails.
- All are mode 600 and owned by root.
- Each answered a free models call; `models/gemini-4-neon` answers on both Gemini keys.
- IA and the runner never hold a key, whether in argv, environment or files.

**The metering proxy holds the keys.**
- **Its own user:** it runs as a dedicated system user, `invmeter`, which owns 0600 copies of the keys it needs,
  installed as a root step. It parses untrusted upstream responses, so it gets no more privilege than that.
- **Per-run tokens:** Ultra is shared with other tenants and their sandboxes, so loopback is no trust boundary.
  Each run gets a random token, which IA uses as its API key. The proxy accepts a token only while that run's
  reservation is open, and refuses it once the run ends.
- **Forwarding:** it swaps the token for the real key and forwards the request unchanged.
- **Counting:** it reads the provider's own token counts from each response and prices them. That count is the
  day's total.
- **Logging:** for each request it logs the time, run, host, endpoint, model, status, tokens and cost. It never
  logs headers, bodies or keys.
- **From a task's container** (the TB2 subset runs IA inside one), 127.0.0.1 is the container's own loopback. The
  proxy therefore also listens on the host's address on the task network. The rig gives the container that
  address as a hostname, through `extra_hosts`, as blocked runs already do for the filter. The per-run token is
  the gate there too.
- **Why a proxy:** passing the key in IA's environment, as the rig does, leaves it readable from `/proc` by IA's
  shell, which runs as the same user.

**Budget: $40 a day (UTC) across all providers, enforced three ways:**
1. **Per run:** each run's cap goes to IA as `--max-budget-usd`, so no request starts whose worst case could
   cross it. The runner gives IA the model's price when IA's table lacks it; otherwise IA stops at once, because
   a ceiling can't be held on an unknown cost.
2. **Per day:** before a run starts, its cap is reserved, and the run's token is issued with that reservation.
   The run starts only if the day's spend, plus what's reserved, plus this cap stays under $40. When the run ends,
   its reservation becomes its actual cost.
3. **Hard stop:** once the day's total reaches $40, the proxy refuses every request with HTTP 402, whatever is
   calling, and the runner stops its queue.

**The day's total is the proxy's count** of provider-reported tokens at list price. This was decided on 8 Dec:
- **No admin keys:** an Anthropic Admin API key can create and revoke keys and manage members, far more than a
  usage number needs.
- **Consoles:** the owner checks them by hand when wanted.
- **DeepSeek:** its balance read stays as it is.

**Who runs what:**
- Paid runs go to the orchestrator as scripts it reads and runs; Ultra stays read-only for this work.
- They run only in quiet windows, never during the TB2 repeats (Tuesday to Thursday this week).
- Everything is built and tested on the fake model first. In tests, the fake model also stands in for the
  proxy's upstream.

## B. Model profiles

### B1. What IA does per model today

- **`src/providers/models.ts`:** context window, max output tokens and price, by model id. It covers Claude 5.x,
  DeepSeek, Kimi K2, GLM, Qwen and gpt-oss. Others get 128K, 32K and no price.
- **`src/providers/reasoning.ts`:**
  - Claude's thinking and the efforts each Claude model takes;
  - DeepSeek's thinking toggle;
  - `reasoning_effort` on Chat Completions;
  - left unset, the endpoint's default.
- **Caching:**
  - Anthropic gets `cache_control` on the system prompt, the last tool, and the last block of each of the last
    two user turns;
  - OpenAI-compatible endpoints get their automatic prefix cache, so nothing is sent;
  - Gemini's context cache isn't used.

  The prefix is kept stable: images are dropped in batches (#41), and thinking blocks are kept where the
  provider requires them (#32).
- **Tools:** one set for every model: bash, read, edit (str_replace style), apply_patch (OpenAI's format), write,
  glob, grep, plan, and the job and terminal tools.
  - Other agents' tool names work as aliases, such as `str_replace` and `run_shell_command`, and
    str_replace_editor calls are translated.
  - Arguments are repaired: loose JSON, coercions, other parameter names.
  - Calls written as text are recovered in Qwen's, GLM's, Kimi's, DeepSeek's, Mistral's and Llama's formats
    (`src/util/textcalls.ts`).
- **Parallel calls:** not set, so the endpoint's default applies. A turn's read-only calls run in parallel.
- **Other settings:**
  - compaction happens when the history plus a reserve would outgrow the window;
  - temperature is unset;
  - there is one system prompt.

### B2. The profile

One `ModelProfile`, chosen by provider and model id, holds what is now spread over those files:

- **tools:** which edit tool is offered and the names and shapes of each tool, in the family's native form.
  Aliases and input repair stay on for every family, so a carried-over name still works.
- **parallelToolCalls:** on, off or unset.
- **reasoning:** a base setting, plus a raised one for the plan and the final check.
- **caching:**
  - one of Anthropic breakpoints, automatic prefix, or Gemini context cache;
  - what must stay stable in the prefix.
- **limits:** context window, compaction point, max output tokens and temperature.
- **prompt:** the shared core plus a short family delta.
- **price:** moved over from `models.ts`.

The table is matched like `models.ts`: first match wins, and the CLI's overrides still apply (`--context-window`,
`--effort`, `INVINCIBLE_AGENT_PRICE`).

**The default profile is today's behaviour, exactly.** Golden tests on the fake model pin the request IA sends
for each provider and family: system prompt, tools, reasoning fields and cache marks. Adding the scaffolding
changes no byte of any request.

### B3. Starting points per family

These are what to try first, not decisions. Each one becomes a delta in B4.

| Family | Try first | Already there |
|---|---|---|
| Gemini | Gemini's thought signatures carried back (A5); Gemini CLI's tool names and shapes; its context cache for long prefixes | the OpenAI-compatible path |
| DeepSeek | today's set (the baseline we have measured); thinking per phase | thinking toggle, prices with peak hours |
| Anthropic | str_replace edits and Bash only; effort raised for the plan and the final check | thinking, efforts, cache breakpoints |

Future work, not in scope now:

| Family | Try first | Already there |
|---|---|---|
| OpenAI | apply_patch and `shell` only; the Responses API if its reasoning needs it | apply_patch, `reasoning_effort` |
| Kimi, Qwen, GLM, MiniMax | each family's own coding-CLI habits, read from their sources before choosing | text-call recovery, Kimi and GLM prices |
| Mistral | the same | text-call recovery |

### B4. How a delta lands

Each delta is its own PR:
1. Red first: a golden-request test on the fake model.
2. A trap A/B on that family's model, with the profile against the default, same model, 3 runs each.
3. That model's TB2 subset.

It stays if it helps that family. The default profile's pinned requests show the other families unchanged.
Prompt deltas go through the same steps; none is tuned by taste.

## Order

1. **A, and B's scaffolding** (profiles reproducing today's behaviour), all built and tested on the fake model.
2. **Phase 1's fixes for cheap models:** the completion gate with frozen inputs and the structured final
   verdict, each measured by traps. C turns them on by default for the cheap profiles once measured.
3. **Profiles tuned family by family** against the matrix.
4. **D, the advisor and cascade:** its own arm in the matrix, measured by cost per success.

Paid runs go to the orchestrator as scripts. They run in quiet windows, never during the TB2 repeats.
