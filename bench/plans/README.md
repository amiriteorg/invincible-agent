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

## heldout-donegate.sh: the done-gate, before and after

**The question.** Does the done-gate (#87) raise the pass rate on tasks it wasn't built on? With #87,
before a run ends, the model turns the task's requirements into commands, and the harness runs them as
checks (the `verify` tool).

**The arms.**

| Arm | Invincible-agent | What it has |
|---|---|---|
| before | `4fabe1c22bfd98c29e3422a304b905d21ad44698` | 0.2.0, with #85: under `--timeout`, the turn cap follows the time limit |
| after | `76b2830f0c0fe3e916dc6fc07f32bba19efd5f24` | the before arm plus #87 (the done-gate), #90 (`tool_errors_by`) and #84 (docs only) |

So the comparison measures #87:
- #90 adds a field to `final`, and changes nothing the model is told;
- #85 is in both arms.

**The tasks.** 16 held-out tasks. They are A2's 21 (`docs/cross-model.md`) without 5:
- **Left out:** extract-elf, gcode-to-text, filter-js-from-html, gpt2-codegolf and configure-git-webserver.
  Invincible-agent failed them in the first run of the TB2 repeats.
- **Why:** those failures shaped #85–#90. So they are the development set, and they are reported apart.
- **Also not in the 16:** the dna tasks, and the tasks whose reference solution fails now.

**The settings.**
- **Model:** `deepseek/deepseek-flash`, through the metering proxy.
- **Trials:** 3 attempts per task (Harbor's `-k 3`), 48 trials an arm, 2 at a time.
- **Rig:** blocked, headless, with the install cache.
- **Peak hold:** both arms run at the off-peak price.
- **Cap:** $8 an arm on the proxy.
- **Order:** the arms run one after the other, after the TB2 repeats. A blocked batch starts its own
  filter, and it doesn't start while another run's filter is up.

**Cost and time, estimated** (not measured):
- **Cost:** about $3.5 for the before arm and $3.9–4.4 for the after arm, off-peak, ±50%.
- **Time:** 4–6 h an arm.
- **The basis:**
  - $0.77, measured on 6 Dec, for one pass over A2's 21 tasks;
  - Invincible-agent's later cost per task, measured at about twice that;
  - the gate's extra input.
- **The real cost:** the proxy's count, in each job's `meter-run.json`.

**Running it:**

```sh
bench/plans/heldout-donegate.sh                           # the dry run
bench/plans/heldout-donegate.sh --run                     # both arms: before, then after
bench/plans/heldout-donegate.sh --run --arm after         # the after arm alone, once the before arm has run
bench/plans/heldout-donegate.sh --run --label-suffix r2   # a re-run: heldout-before-r2, heldout-after-r2
```

- **The dry run:** for each arm, Harbor's dry run should report 48 trials.
- **An existing job fails it.** Use `--label-suffix` or `--arm`.
- **Stopping:** SIGTERM to the plan's PID stops the running batch through its `bench/meter.sh`. No later
  arm starts.

**What to report.** Each arm's result files: `results/<job>.json`, and the trials' `final` events.
- **Per task:** passes of 3 in each arm, and the after arm's passes minus the before arm's.
- **The noise:**
  - **Why:** the DeepSeek A/A floor is measured on the trap tasks, not on TB2.
  - **The estimate:** the before arm's per-task spread is the TB2 noise estimate, reported beside the A/A.
  - **The formula:** a task's spread is p(1−p)·3/2, where p is its passes of 3. Summed over the tasks,
    it estimates the variance of one run's score, as `invbench.repeats` does across runs.
- **Done but failed:** trials that ended `done` with reward 0.
- **`max_turns` endings with time left,** in both arms. Expected: 0, since #85 is in both. The first run
  of the TB2 repeats had 1 in 41.
- **The gate,** after arm only: `final.checks` against the reward, `gate_rounds` and `verify_calls`.
- **Tool errors,** after arm only: `tool_errors_by`.
- **Effort:** turns, output tokens and agent time, and the cost of each arm and of each pass.

**Tests:** `bench/tests/test_heldout_donegate.py`. It runs the plan in the rig's sandbox, with fake
Docker, Harbor and control socket.
