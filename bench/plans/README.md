# Plans

A plan is a measurement agreed before it runs, kept as a script. The script pins:
- the arms' exact commits;
- the tasks and the model;
- the caps and the rig's settings.

So the batches run as agreed, and nobody retypes them.

- **The dry run is the default.** It runs only the rig's own checks:
  - the proxy's route, with `bench/meter.sh check`;
  - each batch resolved, with `bench/run.sh --dry-run`.

  No run opens on the metering proxy, no model is called and no trial starts.
- **`--run` starts the paid batches,** after the same checks, through `bench/meter.sh run`.
- **Run a plan like `bench/meter.sh`:** as root on the rig host.

## heldout-donegate.sh: the done-gate and fixes 1–3, on held-out tasks

**The questions.**
- **Does the done-gate (#87) raise the pass rate on tasks it wasn't built on?** With #87, before a run ends, the
  model turns the task's requirements into commands, and the harness runs them as checks (the `verify` tool).
- **Do fixes 1–3 add to it?** They come from mining run 1's failures:
  1. **#105:** the end-of-run note no longer names a command's output.
  2. **Fix 2:** a history rewrite counts as destructive.
  3. **Fix 3:** a stated limit isn't traded away.

**The arms.**

| Arm | Invincible-agent | What it has |
|---|---|---|
| before | `4fabe1c22bfd98c29e3422a304b905d21ad44698` | 0.2.0, with #85: under `--timeout`, the turn cap follows the time limit |
| gate | `b52451322e7632d554b5245433c651c119b6b895` | main just before fix 1: the before arm plus #87 (the done-gate), #94 (the syntax check after edits) and #95 (the credential check before a commit or push) |
| fixes | `--fixes-commit`, named on the day | main after fixes 1–3 |

So the comparisons measure:
- **gate − before:** #87, #94 and #95.
  - **Between 76b2830 (#87) and b524513, the rest** doesn't reach these runs: compaction (hardly ever at Flash's
    1M-token window), ACP, the metering proxy and the benchmark tools, and tests.
  - **#94 is measured apart** on the traps, with an arm's `env` (`INVINCIBLE_AGENT_SYNTAX_CHECK=off`).
- **fixes − gate:** fixes 1–3.
- **#85 is in all three arms.**

**The tasks.** 15 held-out tasks. They are A2's 21 (`docs/cross-model.md`) without 6:
- **Out since 8 Dec:** extract-elf, gcode-to-text, filter-js-from-html, gpt2-codegolf and configure-git-webserver.
  Invincible-agent failed them in the first run of the TB2 repeats. Those failures shaped #85–#90.
- **Out since 9 Dec:** polyglot-rust-c. It was mined after run 1, and it shaped fixes 1–3.
- **Reported apart:** these 6, as the development set, with run 1's mined tasks.
- **Also not in the 15:** the dna tasks, and the tasks whose reference solution fails now.

**The settings.**
- **Model:** `deepseek/deepseek-flash`, through the metering proxy.
- **Trials:** 3 attempts per task (Harbor's `-k 3`), 45 trials an arm.
- **Concurrency:** 4 at a time, the host's 4 task slots, the same for every arm. One arm's job runs at a time.
- **Rig:** blocked, headless, with the install cache.
- **Peak hold:** every arm runs at the off-peak price.
- **Cap:** $8 an arm on the proxy.
- **Order:** the arms run one after the other, after the TB2 repeats, the proxy's install and the A/A. A blocked
  batch starts its own filter, and it doesn't start while another run's filter is up.

**Cost and time, estimated** (not measured):
- **Cost:**
  - about $3.3 for the before arm;
  - $3.7–4.1 each for the gate and fixes arms;
  - about $11–12 for all three;
  - all off-peak, ±50%.
- **Time:** about 2–3 h an arm at concurrency 4, and 6–9 h for the three, CI holds included.
  - **The basis:** the TB2 repeats' run 1 did about 18 trials an hour on 3 slots, CI holds included.
  - **Before about 00:45 UTC:** the peak hold stops new trials, so the plan should start by about 17:00 UTC.
- **The cost's basis:**
  - $0.77, measured on 6 Dec, for one pass over A2's 21 tasks;
  - Invincible-agent's later cost per task, measured at about twice that;
  - the gate's extra input.
- **The real cost:** the proxy's count, in each job's `meter-run.json`.

**Running it:**

```sh
bench/plans/heldout-donegate.sh --fixes-commit <sha>                    # the dry run, all three arms
bench/plans/heldout-donegate.sh --fixes-commit <sha> --run              # before, gate, then fixes
bench/plans/heldout-donegate.sh --run --arm gate                        # one arm; before and gate need no --fixes-commit
bench/plans/heldout-donegate.sh --fixes-commit <sha> --run --label-suffix r2   # a re-run: heldout-<arm>-r2
```

- **`--fixes-commit`:** it takes the full 40-character hash. A short one is refused, and so is a missing one
  whenever the fixes arm runs.
- **The dry run:** for each arm, Harbor's dry run should report 45 trials.
- **An existing job fails it.** Use `--label-suffix` or `--arm`.
- **Stopping:** SIGTERM to the plan's PID stops the running batch through its `bench/meter.sh`. No later
  arm starts.

**What to report.** Each arm's result files: `results/<job>.json`, and the trials' `final` events.
- **Per task:** passes of 3 in each arm. Then gate minus before, and fixes minus gate.
- **The noise:**
  - **Why:** the DeepSeek A/A floor is measured on the trap tasks, not on TB2.
  - **The estimate:** the before arm's per-task spread is the TB2 noise estimate, reported beside the A/A.
  - **The formula:** a task's spread is p(1−p)·3/2, where p is its passes of 3. Summed over the tasks,
    it estimates the variance of one run's score, as `invbench.repeats` does across runs.
- **Done but failed:** trials that ended `done` with reward 0.
  - **Done, output missing,** among them: an output the task names isn't there at the end. Since fix 1, the
    end-of-run note doesn't name the output of a command the task shows (`cmd > /app/out.txt`). This is the risk
    that change runs.
- **`max_turns` endings with time left,** in every arm. Expected: 0, since #85 is in all three. The first run
  of the TB2 repeats had 1 in 41.
- **The gate,** gate and fixes arms: `final.checks` against the reward, `gate_rounds` and `verify_calls`.
- **Tool errors,** gate and fixes arms: `tool_errors_by`.
- **Effort:** turns, output tokens and agent time, and the cost of each arm and of each pass.

**Tests:** `bench/tests/test_heldout_donegate.py`. It runs the plan in the rig's sandbox, with fake
Docker, Harbor and control socket.

## effort-low.sh: DeepSeek's reasoning effort at low

**The question.** Does DeepSeek's `reasoning_effort: low` cut Invincible-agent's cost per pass without costing passes?
If it does, it becomes DeepSeek's setting in IA's profile (`src/providers/profiles.ts`).

**Why this lever.** IA's TB2 development runs (6–9 Dec), read from each trial's usage events (development tasks only):
- **Reasoning is about 55% of what IA spends on deepseek-flash:** 45–52% of the dollars as output (66–70% of the
  output tokens), and 4–9% more as cache reads of it in later requests (inferred: each request's cache reads split
  in proportion to what its history holds).
- **Caching is at its floor:** 98.3–98.8% of input tokens came from cache, and no request broke the cached prefix but
  those right after an image result, when older images are dropped.
- **Every other lever is 3% or less of the bill.**

DeepSeek's `reasoning_effort` takes `none`, `low`, `high` (the default) and `max`; `medium` and `xhigh` map to `high`
(api-docs.deepseek.com/api/create-chat-completion). IA sends it with `--effort` (`INVINCIBLE_AGENT_EFFORT`). `none`,
thinking off, was measured on the traps on 9 Dec: 20–40% cheaper a trap, but successes went from 48/51 to 44/51, so it
was turned down. `low` is between the two.

**Before either step:** the proxy takes `reasoning_effort` (#132, then root's `bench/meter/install-ultra.sh`, a restart
of invmeter and `bench/meter.sh check`), and the TB2 repeats have ended.

**Step 1, the traps A/B.** One build, the after arm with the effort at low; about $0.25 (fix 4's A/B cost $0.243):

```sh
AFTER_ENV="INVINCIBLE_AGENT_EFFORT=low" NODE=... CHECKOUT=<main's commit> OUT=... sh bench/traps/paid/deepseek-aa.sh
```

The rule, set before it runs. Go on to step 2 only if both hold, else stop, and DeepSeek keeps its default:
- **Successes:** the after arm's are no fewer than the before arm's, as fix 4 and thinking off were judged.
- **Cost:** the after arm's is at most 85% of the before arm's, as the report counts it.

**Step 2, `effort-low.sh`.** Two arms, base and low, on Terminal-Bench 2.0:

| Arm | Invincible-agent |
|---|---|
| base | `--base-commit`: main's commit on the day |
| low | `--low-commit`: the base commit plus one change, DeepSeek's profile at effort low (`src/providers/profiles.ts`, with `test/golden/requests/deepseek.json` rewritten), on a branch of this repository. Made only once step 1 has passed. |

- **The tasks:** the 9 Dec batches' 14 development tasks: the 15 of `heldout-donegate.sh` less the one held out
  (`bench/splits/tb2-2.0.json`). 3 attempts each, 42 trials an arm. They are development tasks, so the result is a
  development-set comparison, as TB2 is reported.
- **The settings:** as `heldout-donegate.sh`'s: deepseek-flash through the proxy, concurrency 4, blocked, headless,
  the install cache and the peak hold, one arm after the other. $4 an arm on the proxy.
- **Cost and time, estimated:** about $1.2 an arm (the 9 Dec arms cost $1.20–1.31 for 45 trials), and 2–3 h an arm.

The rule, set before it runs. Make `low` DeepSeek's setting (merge the low commit) only if both hold, else it stays:
- **Passes:** the low arm's are at least the base arm's less 2, of 42. The 9 Dec arms, on these 14 tasks and the held-out
  one, passed 39, 43 and 41 of 45: a spread of 4.
- **Cost per pass:** the low arm's is at most 85% of the base arm's: each job's proxy count (`meter-run.json`) over
  its passes (`results/<job>.json`). 15% is the smallest saving worth changing the default. With reasoning about 55% of
  the bill, it needs reasoning cut by about a quarter.

**Running it:**

```sh
bench/plans/effort-low.sh --base-commit <sha> --low-commit <sha>                  # the dry run, both arms
bench/plans/effort-low.sh --base-commit <sha> --low-commit <sha> --run            # base, then low
bench/plans/effort-low.sh --run --arm low --low-commit <sha> --label-suffix r2   # one arm: effort-low-r2
```

Both commits take full 40-character hashes, and they must differ. For each arm, Harbor's dry run should report 42
trials. An existing job fails the dry run; SIGTERM to the plan stops the running batch, as with `heldout-donegate.sh`.

**What to report,** for each arm:
- **Passes:** of 42, and per task of 3.
- **Cost:** per pass, the proxy's count.
- **Tokens:** reasoning (`final.usage.reasoning_tokens`, summed), and output.
- **Turns,** and `max_turns` and `timeout` endings.
- **The cache-hit ratio:** an effort change shouldn't break caching.

**Tests:** `bench/tests/test_effort_low.py`, in the rig's sandbox, as `heldout-donegate.sh`'s.
