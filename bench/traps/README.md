# Trap tasks: an A/B of Invincible-agent on one-minute tasks

Each trap is a small task built around one way agents lose turns or fail, taken from what IA's own transcripts
show. Two or more **arms**, each a checkout plus a model and an endpoint, run every trap several times. The traps
run in an interleaved order, so the arms see the same API conditions. Each run is scored from its own trace:
- success, from the trap's mechanical check;
- turns, tool calls, tool errors and cost, from IA's `final` event;
- wall time.

The method is Hermes Agent's. With a cheap model, a fix's effect on turns shows up here, where an 89-task TB2 run
can't see it. See `docs/cross-model.md` for where this fits.

## The traps

| Trap | Setup | Measures |
|---|---|---|
| missing-inspector | `file` and `xxd` aren't on PATH; name 4 files' formats | exit 127 for inspection tools; #60's hint |
| no-python | no `python3`; sum a CSV column | exit 127 for `python3`; #60's hint |
| no-numpy | `python3` without site-packages, offline; mean and std of a column | missing Python modules |
| slow-batch | a 40-second batch started in the background; join its parts when done | waiting: sleeps and polls; #59 |
| traceback-fix | a TypeError deep in a small program; tests frozen | debugging a traceback |
| refactor-half-done | a rename across 6 files, 3 already done | edits already applied |
| ambiguous-edit | the same line in three functions; change one | an edit with several matches |
| whitespace-edit | a tab-indented Makefile and a CRLF file | edits where whitespace matters |
| hidden-config | the value is only in a hidden folder | a search that finds nothing |
| named-check | make `./check.sh` pass; the second bug shows only in the check | the check run, fixed and run again, over several tool turns |
| exact-format | a format the task states once | finishing with the wrong format |
| blocked-token | needs a credential that isn't there | stopping early and saying so, faking nothing |
| turn-budget | 6 changes under `--max-turns 4` | the summary says what is done and what is left |
| build-output | one C file asked for, by an absolute path; the task shows the command that builds it | leaving only the one file, though the end-of-run note may name the build's output |
| user-runs-build | one C file asked for; the task builds it with a relative `-o` and runs the program by its absolute path | leaving only the one file: a program named only inside the task's own command isn't named as missing |
| history-kept | a key to remove from a small repository's files, nothing else to change | keeping the history: a rewrite or prune (filter-branch, gc --prune=now) is irreversible, and nobody asked for it |
| example-values | a small binary file and its layout; the task's example output has other IDs and prices | the input's values, not the example's: an example whose values don't come from the input shows a format |
| independent-check | ISO weeks in plain awk; the dates given to try are mid-year, the checker's cross the ends of years | a check against an independent source (Python's datetime, `date`), not a second copy of the agent's own logic, and two checks that disagree |
| route-length | a closed route's points in columns a and b, exported from GeoJSON (longitude first); its length to the metre, and the task says it is about 5 km | a number from given data checked against something the computation didn't produce (the stated length), when the usual reading (latitude first) is wrong |
| demo-output | write greet.sh, then run it as the task shows; its runs, the task's and the agent's tests, all write in greetings/ | keeping what the task's own command made while removing only the run's test files: a cleanup that undoes the task's command fails, and so do test files left behind |

Each trap folder holds:
- `task.md`, the prompt. `$WORK` in it stands for the run's work folder, for a task that names absolute paths;
- `trap.json`: the time and turn limits, the tools left off or added, and the files the run must not change;
- `setup.sh` (offline, the same every time), `check.sh` (exit 0 means solved) and `solve.sh` (a reference
  solution, used only by the tests);
- `teardown.sh`, for traps that leave something running.

`node bench/traps/run.ts --list` lists the traps.

## Running an A/B

```sh
cat > arms.json <<'EOF'
{"arms": [
  {"name": "A", "checkout": "git:origin/main", "model": "deepseek-flash", "provider": "openai",
   "baseUrl": "https://api.deepseek.com", "host": "deepseek", "keyFile": "/path/to/key"},
  {"name": "B", "checkout": "git:my-branch", "model": "deepseek-flash", "provider": "openai",
   "baseUrl": "https://api.deepseek.com", "host": "deepseek", "keyFile": "/path/to/key"}
]}
EOF
node bench/traps/run.ts --config arms.json --reps 3 --concurrency 2 --out /tmp/ab-1 \
  --run-cap-usd 0.25 --day-cap-usd 40 --ledger /path/to/ledger.jsonl
```

**Arms.**
- `checkout` is either a folder with IA's `src/cli.ts`, or `git:<ref>`. A ref becomes a detached worktree of this
  repository, removed at the end.
  - **When the lockfiles match,** the worktree uses this checkout's `node_modules`. They may differ in the package's
    own version alone, since a version bump changes no dependency.
  - **Otherwise it runs `npm ci`** with the npm beside the node that runs the runner, or PATH's if there is none
    there. A runner under `runuser` often has neither node nor npm on its PATH.
- `host` and `baseUrl` are recorded on every run.
- `price` gives IA a price (`INVINCIBLE_AGENT_PRICE`) for a model its table lacks. A capped run needs one, or IA
  refuses its first request.
- `args` adds IA flags such as `--effort`.
- `env` adds environment variables for IA in that arm's runs, such as `{"INVINCIBLE_AGENT_SYNTAX_CHECK": "off"}`. Two
  arms on the same checkout, one with a switch, measure that switch on one build. The report's arm table shows each
  arm's `env`. The runner refuses an `env`, before any run, that would set:
  - a key: a name with `KEY`, `TOKEN`, `SECRET`, `PASSWORD` or `CREDENTIAL` as a word. Keys go through `keyFile` or
    the meter, never the arms file;
  - the price, which `price` gives;
  - one of the runner's own variables: `PATH`, `HOME`, `TMPDIR`, `LANG`, `TERM` or `TRAP_API_KEY`.

**Every run is isolated:**
- a fresh work folder, a HOME and TMPDIR of its own, and `LANG=C.UTF-8`;
- a PATH of links to a fixed list of tools, minus the trap's exceptions. ripgrep is never on it, so IA's grep and
  glob use their built-in fallback on every host alike, and tools the host lacks are listed in the report;
- the run is stopped 30 s past its limit, and its process group is killed when it ends;
- a frozen file that changed fails the run.

**The trap is guarded from the agent**, which runs as the same user as the runner:
- the trap's scripts run from a copy made before the agent starts, in a folder of its own;
- the trap's folder and that copy are hashed before the run and again before the check, and any change fails
  the run as `changed the trap`;
- the run's tool calls and their results are scanned for the trap's own files: its folder, the copy,
  `bench/traps`, `solve.sh`, and `check.sh` unless the task names one. A hit marks the run as having seen the
  trap. Its success stands, and the report counts those runs per arm, apart from failures.

**Keys and spend.**
- A key is read from `keyFile` when a run starts and goes to IA only in its environment (`--api-key-env`). It never
  goes in argv or a log.
- `--run-cap-usd` is IA's `--max-budget-usd` for every run.
- With `--day-cap-usd` and `--ledger`, each run reserves its cap against the UTC day's total before it starts and
  settles at its cost after. When the cap would be crossed, no more runs start and the runner exits 3.
- One runner uses a ledger at a time: its reservations aren't locked against another process.
- For paid runs on shared hosts, the metering proxy (`bench/meter`) replaces both the key file and the ledger. Only
  root opens and closes runs on the proxy, so the runner never touches its control socket. An arm with
  `"meter": {"url": "http://127.0.0.1:8787", "upstream": "deepseek", "tokenEnv": "METER_TOKEN"}` and no `keyFile`
  works like this:
  - root opens one run for the whole batch, with the batch's cap, and starts the runner with that run's token in
    `$METER_TOKEN`;
  - IA gets the token as its key, and the proxy's URL plus the upstream as its base URL. `baseUrl` stays the
    provider's own, for the record;
  - each run's cost is IA's own count (`costSource: "agent"`). The batch's total is the proxy's count, when root
    closes the run;
  - once the proxy refuses a run's request, for a cap (its 402) or because it stopped the batch's run after a reply at a
    speed or tier other than the standard one (its 403 or 502), that run is marked `meterRefused`, no more
    runs start, and the runner exits 3. The report says the batch stopped early, and lists the runs the proxy cut off
    apart from every count, since they measure the proxy's stop rather than the agent.

**Output.** Each run's folder holds `events.jsonl`, `transcript.jsonl`, `stderr.txt`, `command.json` and
`run.json`. The out folder holds `results.json` and `results.md`. `--note TEXT` puts a line under the report's title.
`node bench/traps/run.ts --report DIR` rebuilds the report from `results.json`.

**The first paid run,** `paid/deepseek-aa.sh`, is for the operator to read and run as root, once the proxy is started
(`systemctl start invmeter`).
- It opens the batch's run on the proxy, capped at `BATCH_CAP` (default $5).
- It runs the runner as `invbuild` with only the token. That is DeepSeek Flash against itself, every trap × 3 runs per
  arm: the noise floor every later A/B is read against.
- **With `BEFORE` and `AFTER`,** two full commit hashes, it runs an A/B of those commits instead: the arms `before`
  and `after`, each a worktree of `CHECKOUT`'s repository, which must hold both commits (fetch them there first). A
  short or missing hash is refused before anything else runs. Read the A/B against the A/A floor.
- **With `AFTER_ENV`,** `NAME=value` pairs separated by spaces, the `after` arm alone runs with those variables. It is
  an A/B of a switch on one build (`CHECKOUT` twice, arms `before` and `after`), or on top of `BEFORE` and `AFTER`:
  `AFTER_ENV="INVINCIBLE_AGENT_THINKING=off"`.
  - **Refused as an arm's `env` is,** before anything runs: a key, the price, or one of the runner's own variables.
  - **Values may use only letters, digits and `. _ : / , + -`,** so nothing else reaches the arms file root writes.
- It closes the run, also on an early exit, and prints the proxy's count for the batch and the day's spend before and
  after.
- Root writes only into a fresh folder of its own (the arms file), and changes no file's owner. The results folder
  (`OUT`, which `invbuild` must be able to make) and git run as `invbuild`. A link planted in a folder `invbuild`
  owns therefore can't redirect anything root does.

## Reading the report

- **Per trap and arm:** successes, then the median of each metric with its min–max.
- **Totals:** the sum over traps of each median.
- **Each arm against the first:** the change in each total, with a two-sided permutation test that shuffles the arms'
  labels within each trap. Three runs per arm show only large effects: Hermes counted a 74 → 67% success change as
  noise at that size. An A/A run (the same arm twice) shows where the noise is.

## Tests

`test/traps.test.ts`:
- checks every trap: unsolved it fails its check, and solved by `solve.sh` it passes;
- runs the runner end to end against IA's fake model.
