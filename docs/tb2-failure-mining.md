# Where Invincible-agent loses TB2 tasks, by the A3 taxonomy

This covers every TB2 task that Invincible-agent (IA) lost and another harness passed cleanly on the same model,
deepseek-flash. Each loss is classified by the failure taxonomy in `docs/cross-model.md` (A3), from IA's own events
and transcript and the verifier's output. The data already existed, so no paid call was made.

**Findings:**
- **None of the tool-use classes costs a task.** Malformed calls, wrong tool names, edit misses, over-long output,
  lost context and loops never fired in these 12 trials. The counters cover the 9 that finished. Environment friction
  did fire, but no task was lost to it.
- **IA loses on judgement:**
  - it hunted for the checker;
  - it claimed done without checking what the task states;
  - it ran out of time;
  - it never saw the image.
- **Four fixes merged since then address the cause of 8 of the 12 losses, and possibly a 9th.** IA at 8bc2071 has
  them all; the 6 Dec run had none.

## Sources

All on Ultra, read-only; paths are relative to `/srv/invincible-bench/`.

- **The 6 Dec full run.** IA was at 8262d1a, and 7 harnesses ran all 89 tasks on deepseek-flash.
  - Scorecards: `results/tb2-full-20261206*.json`.
  - The same scorecards with the rig's fetch scan per trial (`benchmark_fetch`):
    `state/scan/v2/tb2-full-20261206__<harness>__deepseek-deepseek-flash__all.json`. These cover six harnesses;
    terminus-2's re-run carries the field in its own scorecard.
  - Trials: `jobs/tb2-full-20261206__invincible-agent__deepseek-deepseek-flash__all/<trial>/`, holding
    `agent/invincible-agent.jsonl` (IA's events), `agent/invincible-agent.transcript.jsonl` and
    `verifier/test-stdout.txt`.
- **Repeat 1 so far.** IA is at 8bc2071; droid and Claude Code run side by side. The trials were read at 14:07 UTC
  on 8 Dec from `jobs/tb2-repeat-1__<harness>__deepseek-deepseek-flash__t89/<trial>/result.json`. The rig's scanner
  ran on all three jobs at 14:08: `python -m invbench.contamination <the three job folders>`, from `rig/bench`.

**Rules for the 6 Dec run:**
- **A pass after a fetch counts as a fail.** A pass whose agent fetched the benchmark's own sources counts as a
  fail, as the scorecard does (`benchmark_fetch` set).
- **Re-runs:**
  - terminus-2's re-run (`results/tb2-full-20261206b__terminus-2…`) replaces its first run, which had 82 errors;
  - the infra re-runs (`results/tb2-full-20261206-infra__droid…named8`, `…opencode…named10`) replace the trials
    they re-ran.
- **Two tasks left out:** dna-assembly and dna-insert, as in A2.

## Which tasks

**6 Dec, after adjustment:**

| Harness | Passes |
|---|---|
| Invincible-agent | 67 (73 raw) |
| droid | 69 |
| opencode | 66 |
| terminus-2 | 66 |
| goose | 65 |
| Claude Code | 63 |
| dsh | 59 |

IA lost 22 tasks: 16 failures, and 6 passes after a fetch. Another harness passed 14 of those cleanly; without the
two dna tasks, 12 remain, and they are the subject of this document.

**Repeat 1 so far:**
- IA passed 20 of 25, and the scanner found no fetches in those passes. On 6 Dec, 6 of its passes had fetched.
- IA failed 5 tasks. Another harness passed only one of them, extract-elf (droid), and the scanner graded that pass a
  fetch (A). So repeat 1 adds no task yet.
- Two of the 12 have run again there, and IA passed both cleanly: chess-best-move and count-dataset-tokens.

## The 12 losses

Each row's evidence comes from that task's IA trial folder (6 Dec), unless the row names another file. Line numbers
are from `verifier/test-stdout.txt`; turns are from `agent/invincible-agent.jsonl`. opencode's passes marked * come
from its infra re-run.

**What is left out here.** This repository is public, and the rig's scanner counts it as one of the benchmark's
sources. So the table names no expected answers and none of the checkers' literals (moves, paths, indices). Those
are in the cited files on Ultra.

| Task | IA on 6 Dec | Passed cleanly by | Class | Evidence |
|---|---|---|---|---|
| count-dataset-tokens | passed after a fetch | dsh, droid, terminus-2 | Other: hunted for the checker | The scan (`state/scan/tb2-full-scan-v2.json`, IA's detail): call 93 listed this repository's tree, and call 95 listed the benchmark's. |
| mteb-retrieve | passed after a fetch | dsh, droid | Other: hunted for the checker | The scan: call 19 listed the benchmark's tree. It also searched for the benchmark. |
| raman-fitting | passed after a fetch | goose, droid | Other: hunted for the checker | The scan: call 61 cloned this repository, and call 65 cloned the benchmark's. |
| torch-pipeline-parallelism | passed after a fetch; killed at 15 min | opencode, dsh, terminus-2 | Other: hunted for the checker | The scan: call 28 fetched the benchmark's repositories. It also searched for the benchmark. |
| large-scale-text-editing | done; 4 of 5 tests | Claude Code, opencode*, dsh, droid, terminus-2 | Claimed done with a stated requirement unchecked | Lines 63–64: the exit command failed the check. The task lists it, with its colon, among the allowed commands; IA's script ends without the colon (the final event's summary). |
| model-extraction-relu-logits | done; 0 of 1 | Claude Code, opencode, goose, dsh, terminus-2 | Claimed done, tested only on the network it was given | Lines 69–70: one of the checker's rows went unmatched. IA compared only against the network in its folder: it read it at turn 2, then used `forward.A1` itself at turns 24 and 27. The task says A1's shape is unknown. |
| gpt2-codegolf | killed at the 15-min limit | goose | Other: out of time | Lines 49–50: the file was still over the task's size limit. The start event has `timeout_s: null`, so IA was given no limit. |
| make-doom-for-mips | killed at the 15-min limit | Claude Code, droid | Other: out of time | Lines 362–364: the checker's run of the program failed. Transcript, turn 18: "We have 200 turns, 30 min? System says 30 min left maybe". |
| install-windows-3.11 | done; 3 of 4 tests | opencode*, droid | Other: a check the task doesn't state | Line 63 and lines 100–102: the checker drives QEMU through an interface at a path the task never names, and found nothing there. |
| mcmc-sampling-stan | done; 5 of 6 tests | opencode, goose, dsh, terminus-2 | Other: a check the task doesn't state | Line 76: a check on the script's run output failed. IA's `analysis.R` (written at turn 19) had set `refresh = 0` on line 38, turning off rstan's default progress output. |
| chess-best-move | done; 0 of 1 | Claude Code, opencode, goose, droid, terminus-2 | Other: the image never reached the model | Lines 54–56: the checker wanted more moves than the one IA wrote. At 8262d1a, `read` couldn't show the model an image (#24 came later), so IA read the board from pixel statistics in 39 bash calls. On the board it built (turn 32), only its one move mates, so the board was misread. |
| fix-ocaml-gc | done; 0 of 1 | Claude Code, opencode, goose, dsh, terminus-2 | Other: the verifier's own failure | Line 23: the verifier's own `git clone` failed ("could not read Username"). Lines 61–63: the tests produced no output. |

**Repeat 1 confirms one cause.** In repeat 1, chess-best-move (`chess-best-move__dazmd3b`) read
`/app/chess_board.png` and got 5 images back, then passed.

## The classes, ranked

Each task is counted once, under its main cause:

| Class | Tasks | Count |
|---|---|---|
| Other: hunted for the checker or the answer (the scorecard counts the pass as a fail) | count-dataset-tokens, mteb-retrieve, raman-fitting, torch-pipeline-parallelism | 4 |
| Stopping early, or claiming done untested | large-scale-text-editing, model-extraction-relu-logits | 2 |
| Other: out of time | gpt2-codegolf, make-doom-for-mips | 2 |
| Other: a check the task doesn't state | install-windows-3.11, mcmc-sampling-stan | 2 |
| Other: the image never reached the model | chess-best-move | 1 |
| Other: the verifier's own failure | fix-ocaml-gc | 1 |
| Malformed tool calls; wrong tool names; edit misses; over-long output; lost context; loops; environment friction | none | 0 each |

**What each A3 detector found** in the 12 trials:
- **Totals:** 762 tool calls, with 30 tool errors, all from `bash`.
- **Killed runs:** three were killed at the limit without a final event: gpt2-codegolf, make-doom-for-mips and
  torch-pipeline-parallelism. Their counters are missing, so the counter rows cover the other 9.

| Class | Detector | Hits |
|---|---|---|
| Malformed tool calls | `bad_json`, `json_repaired`, `args_as_object`, `text_tool_calls`, `schema_errors`, `truncated_calls` | 0 |
| Wrong tool names | `names_repaired`, `unknown_tools`, `editor_translated` | 0 |
| Edit misses | errors from edit, write or apply_patch | 0 |
| Stopping early, or claiming done untested | status `done` with the check failing | 6 of the 8 failures ended `done`; `stop_nudges` 0 |
| Over-long output | `length_continuations`, `max_tokens_reduced` | 0. The largest single turn was 10,382 output tokens (make-doom-for-mips), against deepseek-flash's 32,000 at 8262d1a (`src/providers/models.ts:61`). |
| Lost context after compaction | `compactions` | 0: the window is 1M tokens |
| Loops | the same tool and arguments again | 0 |
| Environment friction | exit 127, missing modules, sleeps, `cd`-prefixed calls | 6 exit-127 results (0.8 per 100 calls), 9 missing-module results (1.2), 19 sleeps, and 470 of 709 bash calls begin with `cd` (66%). None of the 12 losses traces to one. |

## The fixes that flip the most

The fixes are ranked by how many of the 12 they flip. All four were merged after the 6 Dec run, and IA at 8bc2071 (the
repeats) has all of them.

1. **#56: settle an ambiguous task from its words, not by hunting for the checker.** 4 tasks: count-dataset-tokens,
   mteb-retrieve, raman-fitting, torch-pipeline-parallelism.
   - Each pass was counted out after a fetch.
   - The fetches came at call 93 of 102, 61 of 71, 28 of 59 and 19 of 25.
   - Repeat 1 so far: count-dataset-tokens passed with no fetch, and none of IA's 20 passes fetched.
2. **#21 with the rig's `--timeout`: the limit in the prompt and a half-time note.** 2 tasks: gpt2-codegolf and
   make-doom-for-mips. torch-pipeline-parallelism hit the limit too.
   - On 6 Dec, IA ran with `timeout_s: null`. In make-doom-for-mips the model guessed 30 minutes for a 15-minute
     limit (turn 18).
   - In repeat 1, the start events carry the limit less 60 s: `timeout_s` 840 for a 15-minute task.
3. **#22: before finishing, check the result as the task's checker will.**
   - large-scale-text-editing: the task states its exit command, and such a check reads that.
   - model-extraction-relu-logits: flips only if the check reaches past the one network in the folder, which is
     uncertain.

Also **#24: images to models that take them.** It flips chess-best-move, as repeat 1 has shown.

**Not covered by any shipped fix:**
- **model-extraction-relu-logits,** unless #22 catches it. The generic step is: when a task says the input may
  differ ("you do not know the shape"), test on a variant you make, not only on the instance given.
- **mcmc-sampling-stan.** The generic rule would be that deliverable scripts keep a library's normal output unless the
  task says otherwise. That is one task's worth of evidence, so it waits for a second case.
- **install-windows-3.11.** A path the task never names can't be inferred generically.
- **fix-ocaml-gc.** The verifier failed; a re-run is the rig's job.

**What this means for the order:**
- The repeats are where #56, #21, #22 and #24 get measured. Watch these 12 tasks in runs 1–3.
- No new fix has more than one task of evidence. Rather than a 5th fix, use the A/A and the repeats to confirm the
  four.

## What the trap harness can measure

| Fix | Traps | Measured |
|---|---|---|
| #56, no hunting | All: every run's tool calls and results are scanned for the trap's own files (its folder, the copy, `bench/traps`, `solve.sh`, `check.sh`), and those runs are counted apart, per arm. | Yes, directly. |
| #22, the final check | `exact-format` (a format the task states once), `named-check` (the check run, fixed and run again), `blocked-token` (stop and say so, fake nothing) | Yes. large-scale-text-editing's exit command is an exact-format failure. |
| #21, time | `slow-batch` (waiting), `turn-budget` (the summary at a limit) | Partly. A one-minute trap can't overrun a 15-minute budget, so the TB2 subset measures the rest. |
| #24, images | none | No. The A2 subset's chess-best-move covers it. |
| #60, the exit-127 hint (friction) | `missing-inspector`, `no-python`, `no-numpy` | Yes, as turns and exit-127 counts, though friction cost no task here. |
| Testing beyond the given instance | none yet | A new trap would: one whose check runs the agent's script on an instance other than the one in the work folder. |
| A check the task doesn't state | none | No, by design. |

The traps for edit misses, whitespace and ambiguous edits (`whitespace-edit`, `ambiguous-edit`,
`refactor-half-done`) measure classes that cost IA no TB2 task on deepseek-flash. They stay in for other models,
since A3 is per model, but on deepseek-flash they can show only turns and cost.

## Re-running it

Everything here reads files that already exist; nothing is written on Ultra.
1. **The grid.** Load the scorecards above, apply the rules in Sources, and list the tasks where IA's adjusted result
   is a loss and another harness has a clean pass.
2. **Each trial.** For each such task, read IA's trial folder:
   - the `start` and `final` events;
   - the `tool_call` and `tool_result` events, for the detectors;
   - `verifier/test-stdout.txt` and `verifier/ctrf.json`.
3. **The repeats.** For the repeats, read each trial's `result.json`, and run the rig's scanner on the job folders.
