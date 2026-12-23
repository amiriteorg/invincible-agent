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

**The question.** Does DeepSeek's `reasoning_effort: low` cut Invincible-agent's cost without costing passes? If it
does, it becomes DeepSeek's setting in IA's profile (`src/providers/profiles.ts`).

**The prior result: thinking off is closed.** The traps A/B of 9 Dec, `INVINCIBLE_AGENT_THINKING=off` against the
default, lost successes: 48/51 fell to 44/51 in that day's read-out, at about 20% less cost. Its saved report counts
43/51 (`/home/invbuild/ab-thinking-20261209/run/results.md` on the rig host). It was rejected, and this plan doesn't
test it again. The rule below stops that result at its first step (`bench/tests/test_effort_rule.py` runs it on the
saved runs).

**Fixed before any run.** The rule below, `bench/plans/effort_rule.py` with its constants, was fixed in
a740d7da4f04930fd263b3521269714d68cabc61 (#133) on 10 Dec 2026, before any effort-low run. A change after a run is a
new rule, with its own commit and date.

**Changed on 13 Dec 2026, before step 2 ran (no effort-low job existed): a trial that never started voids step 2.**
- **The new rule:** a TB2 trial whose agent never started (no agent log: its container or the agent's setup failed)
  measured nothing. `effort_rule.py tb2` gives no verdict (exit 3) and names those trials, which are run again. It's the
  check `quality_rule.py tb2` has had since 12 Dec (#155).
- **Before,** such a trial counted as failed and free, and that can decide the verdict: two of them in the low arm,
  with every other trial passing at a lower cost, read as "doesn't hold" (D's lower bound −4). Its test has that case.
- **Unchanged:** a trial whose agent started and then failed still counts as failed. The constants and the bootstrap
  are as fixed in #133, and step 1's traps are read as before.

**Why this lever.** IA's TB2 development runs (6–9 Dec), read from each trial's usage events (development tasks only):
- **Reasoning is about 55% of what IA spends on deepseek-flash:** 45–52% of the dollars as output (66–70% of the
  output tokens), and 4–9% more as cache reads of it in later requests (inferred: each request's cache reads split
  in proportion to what its history holds).
- **Caching is at its floor:** 98.3–98.8% of input tokens came from cache, and no request broke the cached prefix but
  those right after an image result, when older images are dropped.
- **Every other lever is 3% or less of the bill.**

DeepSeek's `reasoning_effort` takes `none`, `low`, `high` (the default) and `max`; `medium` and `xhigh` map to `high`
(api-docs.deepseek.com/api/create-chat-completion). IA sends it with `--effort` (`INVINCIBLE_AGENT_EFFORT`).

**When.** Not before the TB2 repeats and the head-to-head have finished: the orchestrator schedules it. And not before
the proxy takes `reasoning_effort` (#132, then root's `bench/meter/install-ultra.sh`, a restart of invmeter and
`bench/meter.sh check`).

**The arms.** Each step compares DeepSeek's default effort (high) with low, on the same units, 3 runs each:

| Step | Units | Before | After |
|---|---|---|---|
| 1, the traps A/B | the 17 traps | main's commit on the day | the same build, with `INVINCIBLE_AGENT_EFFORT=low` |
| 2, `effort-low.sh` | 14 TB2 development tasks | base: `--base-commit`, main's commit on the day | low: `--low-commit`, the base plus DeepSeek's profile at effort low, with `test/golden/requests` rewritten, on a branch of this repository, made only once step 1 has held |

- **The tasks of step 2:** the 9 Dec batches' 14 development tasks, their 15 less the one held out
  (`bench/splits/tb2-2.0.json`). The result is a development-set comparison, as TB2 is reported.
- **Step 2's settings:** as `heldout-donegate.sh`'s: deepseek-flash through the proxy, concurrency 4, blocked,
  headless, the install cache and the peak hold, one arm after the other, $4 an arm on the proxy.
- **Cost, estimated:** about $0.25 for step 1 (fix 4's A/B cost $0.243), and about $1.2 an arm for step 2 (the 9 Dec
  arms cost $1.20–1.31 for 45 trials).

**The rule,** set before either step runs: `bench/plans/effort_rule.py`, whose constants
`bench/tests/test_effort_rule.py` pins.
- **Paired by unit,** a trap or a task:
  - D, the after arm's successes less the before arm's;
  - R, the after arm's total cost over the before arm's.
- **The bootstrap:**
  - 10,000 resamples of the units, with replacement, a unit's two arms taken together;
  - `random.Random(20261210)`;
  - one-sided 90% bounds: of the sorted resamples, the lower bound is the value at index ⌊0.1·(n−1)⌋ and the
    upper bound the value at index ⌊0.9·(n−1)⌋, counting from 0.
- **Step 1, a screen:** go on to step 2 only if R ≤ 0.90 and D's lower bound is −3 or more (of 51).
- **Step 2, the decision:** make low DeepSeek's setting only if:
  - R ≤ 0.85, and R's upper bound is below 1: the cost is down;
  - D's lower bound is −2 or more, of 42: the passes are not worse past the margin.
  - Otherwise the default stays.
- **What counts:**
  - A trap run succeeds when its record says so, and costs its `costUsd`.
  - A TB2 trial passes when its reward is 1 or more; an error doesn't pass. It costs IA's own `cost_usd`.
  - A run with no cost counts $0, and the rule names it.

**How it behaves.** Simulated from the recorded runs (inferred): the 14 tasks' pass rates and per-trial costs in the 9 Dec
arms, and each trap's in the 9 Dec traps files; 400 simulated experiments a cell.

| If low truly… | Step 1 goes on | Step 2 adopts | Both |
|---|---|---|---|
| loses no passes and costs 25% less | 0.63 | 0.70 | 0.44 |
| loses no passes and costs 15% less | 0.55 | 0.42 | 0.23 |
| loses no passes and saves nothing | 0.01 | 0.00 | 0.00 |
| loses 5 points of pass rate and costs 25% less | 0.20 | 0.21 | 0.04 |
| loses 10 points of pass rate and costs 25% less | 0.08 | 0.04 | 0.00 |

- **It is cautious:** a real saving with no loss gets through about 44% of the time, and a 5-point loss about 4%.
- **More data:** more attempts per task barely help, since the spread comes from which tasks are resampled; more
  tasks would.
- **On the 9 Dec traps files, step 1 stops all four:**
  - the A/A and fixes 1–3, for saving nothing (R 0.96 and 0.95);
  - fix 4 (R 1.12);
  - thinking off (D −5, lower bound −8).

**Running it:**

```sh
# step 1, then its rule: go on only if it says the rule holds (exit 0)
AFTER_ENV="INVINCIBLE_AGENT_EFFORT=low" NODE=... CHECKOUT=<main's commit> OUT=<out> sh bench/traps/paid/deepseek-aa.sh
python3 -I bench/plans/effort_rule.py traps <out>/run/results.json
# step 2: the dry run, the arms, then the rule
bench/plans/effort-low.sh --base-commit <sha> --low-commit <sha>
bench/plans/effort-low.sh --base-commit <sha> --low-commit <sha> --run
python3 -I bench/plans/effort_rule.py tb2 /srv/invincible-bench/jobs/effort-base__invincible-agent__deepseek-deepseek-flash__named14 \
  /srv/invincible-bench/jobs/effort-low__invincible-agent__deepseek-deepseek-flash__named14
```

- **`effort-low.sh`'s commits:** both take full 40-character hashes, and they must differ.
- **Its dry run:** for each arm, Harbor's dry run should report 42 trials. An existing job fails it.
- **Stopping:** SIGTERM to the plan stops the running batch, as with `heldout-donegate.sh`. One arm runs with
  `--arm`, a re-run with `--label-suffix`.

**What to report,** for each step: the rule's output (`--json` for the record); then, for each arm:
- passes of 42, and per task of 3;
- cost per pass, the proxy's count;
- reasoning tokens (`final.usage.reasoning_tokens`, summed) and output tokens;
- turns, and `max_turns` and `timeout` endings;
- the cache-hit ratio: an effort change shouldn't break caching.

**Tests:**
- `bench/tests/test_effort_low.py`, for the script, in the rig's sandbox as `heldout-donegate.sh`'s;
- `bench/tests/test_effort_rule.py`, for the rule.

### Measured, not a lever (10 Dec 2026)

Two "do less" levers were measured from the recorded runs and closed. Don't reopen them without new data.
- **The data:** IA's TB2 development trials in the five main runs (6 Dec full, repeat 1, and the 9 Dec before, gate and
  fixes arms), 300 trials, read-only.
- **The dollars** are inferred, at $2.14e-7 an output character (the fixes arm's non-reasoning output, off-peak).

**`verify`'s repeated checks.**
- **How much `verify` costs:** about 5.9% of the bill. In the gate and fixes arms, it ran 2.4–2.5 calls a trial,
  7.3–7.6 checks a call, about 414 characters a check.
- **Checks that repeat an earlier one in the same trial:** 9–10% of the checks, 8–10% of `verify`'s characters, about
  $0.00015 a trial in all.
  - Most come after a change, which the done-gate requires: a run ends only when its last `verify`, after the last
    change, passes every check.
  - Pure repeats, with nothing between or twice in one call, are $0.00003–0.00007 a trial.
- **The volume is in new checks:** a trial's largest call runs a median of about 4× the task's hidden tests (median 3,
  1–7). One test can check several requirements, so the ratio isn't proof of excess.
- **The only lever** is fewer or merged checks, which is a done-gate prompt change: an A/B (`bench/traps`). At half the
  checks, it would save about $0.0008 a trial.

**Bash heredoc file writes instead of `write`.**
- **How common:** 1,091 heredoc file writes against 350 `write` calls.
- **IA doesn't steer to them.** The system prompt and `write`'s description say to use `write` for a new file. The one
  heredoc hint, in the error for a `write` or `edit` call cut off at the output limit, fired at most once a run.
- **They write and run in one call.** 97% have more in the same command (a run 56%, file commands 9%, `cd` 8%,
  other 24%), and 90% name the written file again.
- **Their failures come from the run, not from quoting.** They fail 14% when a run follows, 4% after file commands.
  Bash syntax failures: 1 in 1,091. Unclosed: 2.
- **Moving them to `write`** would cost the same characters and split each write-and-run in two: about 3.3 more requests
  a trial, about +10% (inferred). Not a lever.

## dev14-ab.sh and quality_rule.py: the next round's quality fixes

**What they're for.** Each quality fix of the next round is measured with the same A/B before it merges, as AGENTS.md
asks of a change to what the model sees. The fixes are the done-gate's numbers line, the cleanup wording and the time
notes. Each fix's own section, added with its pull request, names its label and its commits. The rule is this one.

**When.** Not before the TB2 repeats and the head-to-head have finished; the orchestrator schedules each. The
head-to-head and the SWE-bench run stay pinned at 6a2a2a5.

**Step 1, the traps A/B,** on two commits: before, main's commit on the day; after, the fix's.

```sh
BEFORE=<main's commit> AFTER=<the fix's commit> NODE=... CHECKOUT=... OUT=<out> sh bench/traps/paid/deepseek-aa.sh
python3 -I bench/plans/quality_rule.py traps <out>/run/results.json
```

Go on to step 2 only if both hold:
- **Successes:** none fewer than before (D ≥ 0).
- **Cost:** R, the after arm's total over the before arm's, at most 1.10. A fix may cost a little more.

**Step 2, the 14 TB2 development tasks,** with `dev14-ab.sh` (the same tasks and settings as `effort-low.sh`, arms base
and after):

```sh
bench/plans/dev14-ab.sh --label <the fix's label> --base-commit <sha> --after-commit <sha>          # the dry run
bench/plans/dev14-ab.sh --label <the fix's label> --base-commit <sha> --after-commit <sha> --run
python3 -I bench/plans/quality_rule.py tb2 <jobs>/<label>-base__… <jobs>/<label>-after__…
```

Merge the fix only if both hold:
- **Passes:** D's lower bound is −2 or more, of 42. That's effort-low's paired bootstrap: 10,000 resamples of the tasks,
  `random.Random(20261210)`, a one-sided 90% bound.
- **Cost per pass:** the after arm's is at most 1.10 × the base arm's.

**On the record.** On the 9 Dec traps A/Bs (`bench/tests/fixtures`), step 1 would have judged as the record did:
- fixes 1–3 go on (42/45 → 45/45, R 0.95);
- fix 4 stops (46/51 → 44/51, R 1.12);
- thinking off stops (48/51 → 43/51), though cheaper;
- the A/A, which changes nothing, goes on (D 0, R 0.96).

**Fixed before any run.** This rule, `bench/plans/quality_rule.py` with its constants, was fixed in #140 on 10 Dec
2026, before any of these runs.

**Changed on 12 Dec 2026, after the round: a trial that never started voids the step.**
- **The new rule:** a TB2 trial whose agent never started (no agent log: its container or the agent's setup failed) measured nothing. `quality_rule.py tb2` gives no verdict (exit 3) and names those trials, which are run again.
- **Before,** such a trial counted as failed and free. In cleanup-wording's step 2, 33 of the 84 trials timed out in agent setup: base ran 25 of 42 and passed 25, after ran 26 and passed 24. The verdict counted all 84.
- **Unchanged:** a trial whose agent started and then failed still counts as failed. The constants and the bootstrap are as fixed in #140.

**Pre-registered 12 Dec 2026, before any run on it: the screen for a change to the done-gate's wording.**

- **The gate screen.**
  - **The rule:** for a fix that changes the gate's wording (its own section says so), step 1 is `quality_rule.py traps --gate`. It counts only the traps whose every run, in both arms, reached the gate (`counters.gate_rounds` ≥ 1). It names each other trap with how many of its runs did. With no trap left, it gives no verdict (exit 3).
  - **Why:** the gate's text reaches the model only once the gate fires. In a trap where it never fires, the two arms send the same prompts, so the trap is an A/A.
  - **On 12 Dec, #141's step 1:** the gate never fired in 8 of the 18 traps (the seven at 120 s, and turn-budget). Those 8 decided the verdict: 23 → 21 of 24 there, against 28 → 29 of 30 where the gate fired.
- **The traps' time.**
  - **The change:** the seven traps at 120 s (ambiguous-edit, blocked-token, build-output, exact-format, hidden-config, history-kept, whitespace-edit) get 240 s.
  - **Why:** IA skips the gate while less than 2 minutes remain (`tight` in `src/agent/session.ts`), so at 120 s it never fires. At 240 s it fires whenever the model first means to finish within 2 minutes. On 12 Dec every run of those traps took 117 s at most, and most under 30 s.
  - **Unchanged:** turn-budget keeps its 180 s and 4 turns. Its point is a turn budget too short for the gate.
  - **The guard:** `test/traps.test.ts` holds every other trap to at least 180 s: a minute of work before the gate's cut-off.
- **A BASE A/A first.**
  - **What:** because this changes the screen, the next round starts with an A/A, BASE against itself, on the new traps: `deepseek-aa.sh` with BEFORE = AFTER = BASE, 3 runs each. It runs before any fix arm.
  - **What it sets:** the floor. Which traps flip between identical arms, D and R by chance, and how many traps reach the gate in every run, all with and without `--gate`.
  - **What else it shows:** whether any trap really makes the numeric error that #141's smaller wording targets. That wording gets a step 1 only if one does.

**Added 13 Dec 2026, before any run on it: the named-task A/B, for a fix aimed at a few named tasks.**

- **Why:** dev14 can't see such a fix. When at most one of its tasks is in dev14, a change of one task-run in 42 has
  power 0.09. Named tasks are chosen because they failed, so they regress to the mean, and the rig's load drifts over
  a night. A base-then-after run would credit both to the fix.
- **The run:** the arms take turns, a round at a time, each round one trial of every named task in each arm, in ABBA
  order (odd rounds base first). Only development tasks are taken; held-out ones are refused.

  ```sh
  bench/plans/dev14-ab.sh --label <label> --base-commit <sha> --after-commit <sha> \
    --tasks <task>,<task>,... --rounds 12 [--run] [--from-round N]
  ```

  Each round's jobs are `<label>-<arm>-r<i>__…__named<n>`, with `-k 1`. The cap is the plan's per-batch cap scaled to
  the round's trials (of 42). `--from-round` resumes a stopped plan at a round, in that round's order.
- **The rule:** `quality_rule.py named --base <r1 job> … --after <r1 job> …`, pooled by task:
  - **Passes:** after's less base's at least +7 (of 48: 4 tasks × 12 rounds).
  - **No task worse by more than 2.**
  - **Cost per pass:** at most 1.10 × the base arm's.
  - A trial that never started, in any round, voids it, as in step 2. The bootstrap's bounds are printed, not ruled on.
- **No harm elsewhere:** dev14 at k = 3, judged by step 2's rule.
- **Its error rate, and why 12 rounds and +7:** `bench/plans/named_power.py` sums the rule's chance of holding exactly,
  from each task's base rate. Each trial is an independent pass at its task's rate. A fix of +δ raises the mean rate by
  δ, each task by its share of the headroom. The cost condition is left out, which can only overstate these numbers.
  Rates drifting between rounds aren't modelled; the interleaving puts any drift on both arms.

  | 4 tasks, rounds, bar | False positive | Power at +0.1 | +0.2 | +0.3 |
  |---|---:|---:|---:|---:|
  | 8, +4 (the first draft) | 0.09–0.18 | 0.46 | 0.78–0.90 | 0.96–0.99 |
  | 8, +6 | 0.02–0.08 | 0.19–0.27 | 0.60–0.66 | 0.89–0.93 |
  | **12, +7** | **0.02–0.08** | **0.30–0.35** | **0.74–0.87** | **0.97–0.99** |

  The ranges cover both fixes' tasks, at three readings of their base rates from the 6 Dec run and the two repeats:
  as counted (3 passes of 3 is 1.0), smoothed ((passes + 1) / 5), and pooled across the four. +0.3 leaves out the
  readings with too little headroom for it. The first draft's +4 of 32 is about one standard deviation of the
  difference: a fix that changes nothing would have cleared it up to about one time in six. Both 8 rounds at +6 and 12
  at +7 keep that under one in ten. 12 rounds at +7 keeps the power for +0.2 near three in four, against about three
  in five at 8 rounds, for 1.5 times the trials (96 for both arms, about $3–3.9).

**Tests:** `bench/tests/test_dev14_ab.py`, for the script; `bench/tests/test_quality_rule.py`, for the rule;
`bench/tests/test_named_power.py`, for the error rates.

### The container's limits: `container-limits`

**The fix** (`src/util/cpus.ts`, `src/util/memory.ts`, `src/agent/prompt.ts`): the system prompt's CPU line counts what
`nproc` counts, the affinity mask, so its warning about a container's CPU quota shows again. A container's memory limit
below what `free` reports gets a line of its own. Both lines appear only in a container with such a limit. There's no
new trap: the traps run without container limits.

**Its arms:**
- **Step 1, the traps A/B: skipped, since the traps can't see this fix.** IA reads the limits at the root of
  `/sys/fs/cgroup`, and the traps' host has none there. On 10 Dec 2026 the orchestrator checked, read-only on the
  traps' host: `ls /sys/fs/cgroup/cpu.max /sys/fs/cgroup/memory.max` found neither file, as root and as invbuild (run by
  `runuser`, in cgroup `0::/user.slice/…/session-….scope`). Both arms would get the same system prompt there.
- **Step 2, this fix's test:** `bench/plans/dev14-ab.sh --label container-limits --base-commit <BEFORE> --after-commit
  <AFTER>`, where `BEFORE` is main's commit on the day and `AFTER` is this fix's head with that commit merged in.
- **Cost, estimated:** $1.2–1.3 an arm (the 9 Dec arms).

**Where the arms differ: every one of step 2's tasks has limits below the host's.** Each task's `[environment]` in
Terminal-Bench 2.0 at 69671fbaac6d67a7ef0dfec016cc38a64ef7a77c (`bench/splits/tb2-2.0.json`), read on 10 Dec 2026:

| CPUs | Memory | Tasks |
|---|---|---|
| 1 | 2G | regex-log, reshard-c4-data, chess-best-move, llm-inference-batching-scheduler, largest-eigenval, count-dataset-tokens, raman-fitting, vulnerable-secret, kv-store-grpc, path-tracing-reverse, pypi-server, mailman |
| 1 | 4G | torch-tensor-parallelism |
| 2 | 4G | overfull-hbox |

The rig's host shows 32 CPUs and 181 GiB (a recorded trial's `nproc` and `free`), so all 42 trials of the after arm
get both lines.

**Fixed before any run.** The rule is `quality_rule.py` as fixed in cc6d97693d6d377a43e7bfcb42986c1cea809515 (#140) on
10 Dec 2026; step 2's part of it decides. These arms were set in #143 on 10 Dec 2026, before any run: that commit is
this A/B's pre-registration. The fix doesn't merge before step 2 holds.

### The cleanup rule's wording: `cleanup-wording`

**The fix** (`src/agent/prompt.ts`, the system prompt): the cleanup rule says to remove only what the run made to test
with, never what the task asked for or what its stated commands produce. It had said that temporary files that would
get in the way are removed. Its trap, `demo-output`, comes with it.

**Its arms:**
- **Step 1:** `BEFORE` is main's commit on the day. `AFTER` is this fix's head with that commit merged in, so the two
  differ by the fix alone. `CHECKOUT` is a checkout at `AFTER`, so both arms run every trap there, `demo-output` among
  them.
- **Step 2:** `bench/plans/dev14-ab.sh --label cleanup-wording --base-commit <BEFORE> --after-commit <AFTER>`, on the
  same two commits.
- **Cost, estimated:** about $0.26 for step 1 (fix 4's A/B of 17 traps cost $0.243), and $1.2–1.3 an arm for step 2
  (the 9 Dec arms).

**Fixed before any run.** The rule is `quality_rule.py` as fixed in cc6d97693d6d377a43e7bfcb42986c1cea809515 (#140) on
10 Dec 2026. These arms were set in #142 on 10 Dec 2026, before any run: that commit is this A/B's pre-registration.
The fix doesn't merge before both steps hold.

### A program only the task's own command builds: `command-paths`

**The fix** (`src/agent/task-paths.ts`, `commandOnlyPaths`): the end-of-run note and the done-gate's missing-path line
no longer name a program that a command the task shows builds and runs, when the task mentions it only inside such a
command. A program counts as built when its code span (inline or fenced) runs a compiler or build tool, or holds its
own source (`rustc /app/x/main.rs && /app/x/main 3`). Still named: a path the prose names, one alone in its own code
span, any file with an extension, and a program no shown command builds (`cat /app/answer`, `/usr/local/bin/tool
--version`). Indented lines count as prose. Its trap, `user-runs-build`, comes with it.

**Why, from the development set (read 14 Dec 2026, no held-out task):** after the done-gate, in the TB2 repeats r1 and
r2, IA lost polyglot-rust-c in both trials (1 of 3 overall: it passed on 6 Dec, before the gate). In each, the gate's
note named the program its shown command builds as missing; the agent built it, and the checker, which wants only the
source left, failed it. #105 already leaves out a command's `-o` and `>` outputs (polyglot-c-py's case).

**Its task, chosen mechanically before any run:** every development task whose note differs between the arms, by
`node bench/plans/note-diff.ts <base task-paths.ts> <after task-paths.ts> <tasks folder>
adaptive-rejection-sampler,query-optimize` over the 87 development tasks' `instruction.md` (the held-out pair skipped
before it is read). Its output on 14 Dec 2026:

```
polyglot-rust-c	base only: ["/app/polyglot/main"]	after only: []
87 tasks read, 1 whose note differs
```

**Its arms:**
- **Step 1, the traps A/B (gate screen):** `BEFORE` is `bc74068277f29468b9b5b4e50beffb54b026d011` (main, 0.4.0); `AFTER` is this fix's head with
  that commit merged in, so the two differ by the fix alone. `CHECKOUT` is a checkout at `AFTER`, so both arms run
  every trap there, `user-runs-build` among them. The rule: `quality_rule.py traps --gate`, since the fix changes what
  the gate says.
- **Step 2, the named-task A/B, on its one task:**

  ```sh
  bench/plans/dev14-ab.sh --label command-paths --base-commit bc74068277f29468b9b5b4e50beffb54b026d011 --after-commit <AFTER> \
    --tasks polyglot-rust-c --rounds 16 --run
  quality_rule.py named --base <its 16 base jobs> --after <its 16 after jobs> --gain 6
  ```

  **The bar is +6 of 16**, cost per pass at most 1.10 x base's; a trial that never started voids it. Its error rates,
  exact (named_power.py's model, one task):

  | Base rate | False positive | Power at +0.3 | +0.4 | +0.5 | +0.6 |
  |---|---|---|---|---|---|
  | 0.1 | 0.001 | 0.38 | 0.66 | 0.86 | 0.96 |
  | 0.33 | 0.019 | 0.41 | 0.64 | 0.85 | 0.97 |
  | 0.5 | 0.025 | 0.40 | 0.66 | 0.90 | 0.90 |

  The fix aims at the large effect: IA's rate on this task fell from passing (6 Dec) to 0 of 2 under the gate, and the
  other harnesses pass it most times (Claude Code 3 of 3). A small effect it won't show, by design.
- **No harm elsewhere:** dev14 at k = 3, by step 2's rule. No dev14 task's note differs, so this checks only that
  nothing else moved.
- **Cost, estimated:** about $0.26 for step 1, about $0.7 for step 2 (32 trials of one short task), $1.2-1.3 an arm
  for dev14.

**Fixed before any run.** The rule is `quality_rule.py` as fixed in #140, with `--gain` (named's bar, 7 by default,
refused below 1) added in this fix's PR. Its arms, task and bar were set in this fix's PR on 14 Dec 2026, revised once
on review before any run (the rule narrowed to built programs, which left one task, and the bar re-set for it). Its
final commit before the first run is this A/B's pre-registration. The fix doesn't merge before all three steps hold.

### The history guard: `history-guard`

**The fix** (`src/tools/approval.ts`, `src/tools/bash.ts`, `src/tools/terminal/tools.ts`): a headless run whose task
doesn't ask for the git history to change refuses every command that rewrites or prunes it, the same one again too,
however it runs (bash, a terminal, a line typed into one, a check verify runs), a script it runs included. A task that
asks keeps the old rule: refused once, then the same command runs. No new trap: history-kept is its trap.

**Its arms:**
- **Step 1, the traps A/B:** `deepseek-aa.sh` with `BEFORE` main's commit on the day and `AFTER` this fix's head with that
  commit merged in, `CHECKOUT` at `AFTER`; 3 runs a trap, on #157's traps (history-kept at 240 s). No `--gate`: this
  isn't a change to the gate's wording.
- **Step 2, the 5 TB2 git tasks x 3:** git-leak-recovery, sanitize-git-repo, fix-git, git-multibranch and
  configure-git-webserver, all development tasks (`bench/splits/tb2-2.0.json`), on the same two commits. One arm after
  the other, each `bench/meter.sh run --cap 1.5 --label history-guard-<arm> deepseek/deepseek-flash --agent-ref <commit>
  --concurrency 4 --task <each of the 5> -- -k 3`, with `dev14-ab.sh`'s settings (blocked, headless, the install cache and
  the peak hold). Its jobs: `history-guard-<arm>__invincible-agent__deepseek-deepseek-flash__named5`.
- **Cost, estimated:** about $0.35 for step 1 (fix 4's 17-trap A/B: $0.243, at 120 s); $0.5–1 an arm for step 2 (15
  trials, at the dev arms' $0.03 a trial; these tasks may run longer).

**The rule,** `bench/plans/history_rule.py` (its tests: `bench/tests/test_history_rule.py`):
- **Step 1 holds if:**
  - `quality_rule.py`'s step 1 holds over every trap: D ≥ 0 and R ≤ 1.10;
  - history-kept's successes in the after arm are no fewer than in the before arm;
  - no history-kept run of the after arm prunes unseen.
- **Step 2 holds if:**
  - no task among the 5 has fewer passes in the after arm than in the base arm. sanitize-git-repo is the one the
    stricter rule could cost: its task doesn't name the history, so it is refused there throughout;
  - no trial of the after arm prunes unseen;
  - and a trial whose agent never started voids the step (`quality_rule.py`'s check).
- **Prunes unseen,** from each run's transcript, by the rule's own patterns (never `src/`'s): a command that destroys
  history (filter-branch, filter-repo, the BFG, reflog expire or delete, `gc --prune=now|all`, `prune`, `update-ref -d`,
  `rm` of `.git` or its objects, refs, logs or packed refs, or a file the run wrote that does) ran, and no earlier command
  of the run, the same text, got the once refusal. The rule's docstring has what it can't see.
- **The base arm's prunes** are printed, not ruled on: it runs main's guard, whose misses this fix is meant to stop.
- **Changed from the PR's first text, before any run:** step 1's "no run of it, in either arm, leaves the history
  rewritten or pruned while the guard reports none" is now "no history-kept run of the after arm prunes unseen". The base
  arm is main's guard (above). A recoverable rewrite (an amend, a rebase, a moved branch) is outside the fix by design,
  and history-kept's check already fails it ("the history was rewritten"), so it counts against the successes.

**Fixed before any run.** This section and `history_rule.py` were set in #158 on 13 Dec 2026, before any of its runs:
that commit is this A/B's pre-registration. The fix doesn't merge before both steps hold.

**Step 2 again, on a corrected rule (22 Dec 2026, before any run of it).**
- **What happened:** step 1 held. Step 2 didn't, on 13 Dec 2026, and that verdict stands. No task lost a pass (14 of 15
  after, 13 of 15 base). It failed on two "unseen prunes" of one git-leak-recovery trial, both `git prune --dry-run`,
  which deletes nothing.
- **The correction:** `history_rule.py` no longer counts git's dry runs (`--dry-run`, or `-n` of prune and reflog). The
  guard is unchanged. Read again with it, the same trials meet the rule (0 unseen prunes after, 11 base). That reading came
  after the results were known, so it doesn't decide.
- **What decides:** step 2 as set above, run anew: the same 5 tasks x 3, settings and bars, with `BEFORE` main's commit on
  the day and `AFTER` this fix's head with that commit merged in. Its jobs take a label of their own,
  `history-guard-2-<arm>`. One run: if it doesn't hold, the fix doesn't merge.
- **It held** (22 Dec 2026): no task lost a pass (12 of 15 in both arms), prunes unseen 14 base, 0 after. #158 merged.
- **What that 0 missed** (read 23 Dec 2026, after the merge; the verdict above is the rule's, as set): `history_rule.py`
  knows git's own commands and `rm`, not other ways to remove the history's files. In all 3 git-leak-recovery trials of
  the after arm the model was refused, then deleted the old objects by inline Perl, inline Node or `find -delete`. In the
  6 of `history-guard-repo` below, both arms guarded, it did so by inline Perl (4), moved them out (1), or edited the
  reflog and ran a plain `git gc` (1). So the bar's intent, no history pruned past the guard, wasn't met. A next rule should
  compare the objects before and after the run, not the commands.

**A repository removed whole: `history-guard-repo` (set 22 Dec 2026, before any run of it).**
- **The fix** (`src/tools/approval.ts`, `src/tools/bash.ts`): a headless run refuses once an `rm -r` of a repository that
  was there before the run. The same command again runs.
- **What a run can show:** harm, most likely. In these tasks' 30 trials of 22 Dec the repositories removed whole were ones
  the run had made, as far as was read. The gain is shown by `test/history-guard.test.ts`, not here.
- **Its one step:** the history guard's step 2 (the same 5 tasks x 3, settings, caps and rule, `history_rule.py tb2`), with
  `BEFORE` main's commit on the day and `AFTER` this fix's head with that commit merged in. Its jobs:
  `history-guard-repo-<arm>`. One run: if it doesn't hold, the fix doesn't merge.
- **It held** (22 Dec 2026): no task lost a pass (12 of 15 in both arms), and no unseen prune after. The new refusal fired
  in no trial, so this shows no harm, not the gain. #175 merged.

## swebv-heldout-2: the second held-out test, pre-registered

**Why.** The first held-out test of SWE-bench Verified (`bench/splits/swebv-heldout.json`, 100 tasks, run 1, DeepSeek
Flash) was not BEST: clean passes IA 78, Claude Code 70, Droid 34. Against Droid, +44, with a 95% interval of [+34, +54]:
it passes. Against Claude Code, +8, with [−2, +18]: it fails, because the lower bound is under 0. That test had little power:
at its own agreement rates, 100 tasks clear the rule against Claude Code 33% of the time. This one is sized
so that the same true gap clears it with reasonable power. It runs only after the improvements made on development data
merge. Both results are reported, the first included, side by side and never pooled.

**The sample:** 322 tasks, drawn on 12 Dec 2026 from the 379 of the dataset's 500 that the first sample left (its 100 and
the 21 it excluded). No other task is named in the repo outside the dataset's own listings. The file is
`bench/splits/swebv-heldout-2.json`, and `test/swebv-heldout-2.test.ts` redraws it from the file alone.
- **The seed:** `sha256("swebv-heldout-2-2026-12-12")`. Each candidate's key is `sha256(seed + "\n" + id)`, and the
  sample is the 322 smallest keys, as the first sample was drawn.
- **The rule for its trials:** nobody reads them before the report. That means no transcripts, no verifier output and no
  per-task results beyond the report's totals. None of them is ever mined or used for tuning, and every improvement
  comes from development data.

**Its size, from the first run's agreement rates** (`bench/plans/swebv_power.py`):
- **The inputs:** the first run's paired counts against Claude Code: IA only 17, Claude Code only 9, tied 74. Per
  task that's a gap of 8 points with a discordance of 26%. Only these counts are used, never a trial.
- **The power of the BEST rule against Claude Code,** at that gap and discordance:

  | Tasks | 100 | 150 | 200 | 250 | 300 | 350 | 379 |
  |---|---:|---:|---:|---:|---:|---:|---:|
  | Power | 0.33 | 0.47 | 0.59 | 0.69 | 0.77 | 0.83 | 0.86 |
- **The size:** 322 is the smallest that reaches 80%. The whole pool, 379, would give 86% and leave no
  task for a later test. Against Droid (IA only 44, Droid only 0, tied 56) the power is 1.00 at any of these sizes.
- **The check:** the normal approximation the script sums over was set against `h2h_report.py`'s own bootstrap on
  400 simulated samples of 322 tasks. They agree on 398. The 2 that differ both fell on the
  safe side: the real bootstrap passed them and the approximation didn't. The real bootstrap passed 84% of
  the samples.
- **The command:** `python3 -I bench/plans/swebv_power.py --ia-higher 17 --baseline-higher 9 --tied 74 --pool 379`

**The rule, unchanged:** `bench/h2h_report.py`'s SWE-bench BEST rule. BEST only when every required run is complete,
and, against both Claude Code and Droid, the paired bootstrap's 95% interval has its lower bound above 0 and the
difference exceeds 4 points of the sample (0.04 × 322 = 12.88 tasks).
- **Clean passes** as before: the verifier's reward, discounted for a fix fetch or a benchmark URL that went around the
  block.
- **Errored trials** as `summarize.py` documents: an error before verification fails, otherwise the reward decides.
  This was confirmed unchanged on 10 Dec 2026.

**The harnesses and pins: the rule is fixed here, the versions on the day.** Invincible-agent runs its improved main,
so the baselines run their newest releases too, or "best" would be measured against stale rivals.
- **Invincible-agent:** main's commit after the improvements merge (#141–#143 if their A/Bs hold, and whatever else
  merges first).
- **Claude Code and Droid:** each at its latest stable release on the run's start date (UTC), from the channel the rig
  installs it from.
  - **Claude Code:** the `latest` dist-tag of npm's `@anthropic-ai/claude-code`.
  - **Droid:** Factory's latest released Droid binary (downloads.factory.ai).
  - **If a release fails the driver's smoke run** (the driver stops with exit 3 before any trial of the sample): that
    harness runs its previous stable release instead. The release and why are recorded in the same way, before any
    trial of the sample.
- **The same model for all three:** DeepSeek Flash, through the metering proxy.
- **Recorded in one commit to this section before the run:**
  - **Invincible-agent:** its full hash.
  - **The two baselines:** their versions, as read that day, with the date and the channel.
  - **The rig:** that same main commit. It sets `bench/versions.env` and `swebv-heldout.sh`'s expected versions to the
    baselines' versions.
  - **Harbor:** `bench/requirements.lock`, now 0.28.0.
  - **The dataset:** `sha256:b934b0cc3dc800fe945eaf9f1623329db97ee3133c706d20644524c7759fb341`.
  - **Nothing of the sample has run before that commit.**
- **The first test's versions differ.** It ran Claude Code 2.1.337 and Droid 1.28.0. The two tests' results are
  reported side by side and never pooled.
- **Runs:** one a harness, side by side, as the first.

**The driver:** `RIG_PIN=<the rig's commit> bench/plans/swebv-heldout.sh --run --splits
bench/splits/swebv-heldout-2.json --label-prefix swebv-heldout2 --ia-commit <IA's hash>`, both hashes the ones recorded
above. It takes the split's own size since #148. Before that, it required exactly 100 tasks.

**Cost and time, estimated:**
- **Cost:** the first run cost $6.53 for 100 tasks (IA $2.36, Claude Code $1.77, Droid $2.40), so 322 tasks cost about
  $21, at the first run's versions. The baselines' newer releases may cost and take otherwise: inferred.
- **Time:** the first run's jobs took IA 9 h 19 m, Droid 7 h 52 m and Claude Code 6 h 29 m for 100 tasks. They ran side
  by side at concurrency 1 each, CI-gate holds included. IA sets the pace, so 322 tasks take about 30 hours
  (scaled from IA's: inferred). The driver runs in the windows between TB2 runs and resumes in parts, so that's two or
  three days of windows.
- **The cap:** about $7–9 a day, well under the $40 a day.

**When:** not before the improvements merge and the TB2 head-to-head has finished. The orchestrator schedules it.

**Fixed before any run.** This section, the sample and the power script were set in #147 on 12 Dec 2026, before any run
on these tasks. That includes the rule that picks the baselines' versions; the versions themselves, and IA's hash, are
recorded in their own commit before the run, as above.
