# Cross-model: measure first, then model profiles

Design for review, 8 Dec 2026, against main `8bc2071`. It covers A (measure per model) and B (model profiles).
C (verification on by default for cheap profiles) and D (advisor and cascade) follow in the order at the end.
Nothing here is built yet.

**Goal:** Invincible-agent should work well on every major model family and get the most out of the cheaper
ones, with Opus 5.5 as the reference. The families are Anthropic, OpenAI, Google's Gemini, DeepSeek, Kimi, Qwen,
GLM, MiniMax and Mistral. IA's behaviour for a family changes only after a measurement on that family says it
should.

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
| GLM-4.6 | about $7 |
| Kimi K2 | about $9 |
| Sonnet 5.5 | about $15 |
| Opus 5.5 | about $30 |

Other models take more or fewer turns, so read these as within a factor of 2. Gemini, OpenAI, Qwen, MiniMax and
Mistral have no price in that table yet.

**Cost of the traps.** 13 traps × 3 runs cost an estimated $0.2 on deepseek-flash and $8 on Opus 5.5.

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

### A4. The report

For each model and instrument, the report gives:
- success, turns, tool errors, cost and wall time;
- the taxonomy's rates;
- the gap to Opus 5.5, class by class, which is where each family loses.

No profile delta in B lands for a family before its report exists.

### A5. Paid runs: route, keys and budget

These are the owner's decisions of 8 Dec.

**Route.** Direct provider keys, with no gateway. OpenAI models are opened for these evals only.

| Family | Host | Format |
|---|---|---|
| Anthropic | Anthropic API (first-party) | Messages, as today |
| OpenAI | OpenAI API (first-party) | Chat Completions; the Responses API if its reasoning models need it to keep reasoning across turns (to check) |
| Gemini | Google AI Studio (first-party) | its OpenAI-compatible endpoint first (to confirm) |
| Mistral | Mistral API (first-party) | OpenAI-compatible (to confirm) |
| Kimi, Qwen, GLM, MiniMax | DeepInfra | OpenAI-compatible |
| DeepSeek | DeepSeek API (first-party) | as today |

The rig knows one provider, DeepSeek, so a case per host in `run.sh` is the rig's work before the TB2 subset can
run on other families.

**Host, model and precision per run.**
- Each arm names its host and model id.
- On DeepInfra, an arm also names the precision the host lists for that model, since hosts can serve quantized
  weights.
- The report prints these beside every row.
- When comparing against Opus 5.5, a row is marked if it came from a third-party host and its model also has a
  first-party endpoint, as Kimi, Qwen, GLM and MiniMax do.

**Keys.** There is one root-owned file per host, mode 600, in `/root/invincible-bench/keys/` beside DeepSeek's.
Only the metering proxy below reads them. IA and the runner never hold a key, whether in argv, environment or
files.

**The metering proxy** runs on 127.0.0.1, as root, during paid windows. The runner and IA run as `invbuild`.
- IA is pointed at `http://127.0.0.1:<port>/<host>/` with a dummy key and a run id. The proxy adds the real key
  and forwards the request unchanged.
- It reads the provider's own token counts from each response and prices them, so the day's total is the
  providers' counts, not IA's.
- For each request it logs the time, run, host, model, status, tokens and cost, but never headers or bodies.
- **Why not pass the key in IA's environment, as the rig does:** IA's shell runs as the same user, and a
  same-user process can read the agent's environment from `/proc`. The proxy keeps every key out of the agent's
  reach.

**Budget: $40 a day (UTC) across all providers, enforced three ways:**
1. **Per run:** each run's cap goes to IA as `--max-budget-usd`, so no request starts whose worst case could
   cross it. The runner gives IA the model's price when IA's table lacks it; otherwise IA stops at once, because
   a ceiling can't be held on an unknown cost.
2. **Per day:** before a run starts, the runner reserves its cap. The run starts only if the day's spend, plus
   what's reserved, plus this cap stays under $40. When the run ends, its reservation becomes its actual cost.
3. **Hard stop:** once the day's total reaches $40, the proxy refuses every request with HTTP 402, whatever is
   calling, and the runner stops its queue.

**The providers' own accounts.**
- DeepSeek's balance can be read with its key; the rig does so (`invbench.balance`).
- Anthropic's and OpenAI's usage reports need an admin key, and AI Studio's billing can't be read with an API key
  (both to confirm).
- Without those, the daily total is the proxy's count of each provider's reported usage, checked against each
  console by hand.

**Until the keys arrive,** everything is built and tested on the fake model, which also stands in for the
proxy's upstream in tests. Paid runs are DeepSeek only, in quiet windows.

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
| Anthropic | str_replace edits and Bash only; effort raised for the plan and the final check | thinking, efforts, cache breakpoints |
| OpenAI | apply_patch and `shell` only; the Responses API if reasoning needs it | apply_patch, `reasoning_effort` |
| Gemini | Gemini CLI's tool names and shapes; its context cache for long prefixes | the OpenAI-compatible path |
| DeepSeek | today's set (the baseline we have measured); thinking per phase | thinking toggle, prices with peak hours |
| Kimi, Qwen, GLM, MiniMax | each family's own coding-CLI habits, to read from their sources before choosing | text-call recovery, Kimi and GLM prices |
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

Paid runs are DeepSeek only, in quiet windows, until the owner answers on keys and budget.
