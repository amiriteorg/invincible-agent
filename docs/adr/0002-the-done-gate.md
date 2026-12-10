# 0002. The done-gate, and why fix 4 was rejected

- **Status:** accepted. Fix 4 was rejected.
- **Date:** 2026-12-10

## Context

**The main failure was a false "done".** In Terminal-Bench 2 runs, Invincible-agent's commonest failure was declaring a
task done while the task's verifier failed. On run 1 (8 Dec), 11 of its 12 failures among the first 75 tasks were that.
It had checked its work, but not the way the task's checker would.

## Decision

**The done-gate (#87):** before a headless run that used tools ends, the task is quoted back. Its checkable
requirements go to a `verify` tool, each as a shell command that exits 0 only if it holds.
- **Rounds:** the run may end once a `verify` made after that request, and after the last file change, passes every
  check. It asks three times at most.
- **Checks that can't fail** (`true`, `exit 0`, an `echo` alone) count as unchecked.
- **The checklist** names what checkers catch: exact wording, stated limits, outputs parsed back, fresh inputs,
  defaults kept, and nothing copied by hand.
- **The record:** `final` carries `checks`, `gate_rounds` and `verify_calls`.

**Fixes 1–3 shipped with it in 0.3.0:**
- #105: the end-of-run note stops naming a build's output as missing.
- #108: git-history rewrites count as destructive.
- #109: a stated limit holds.

**Measured** by the maintainers' paid runs: 15 tasks × 3 samples, DeepSeek Flash, 9 Dec, with off-peak costs.

| Arm | Passed | Cost | Per pass |
|---|---|---|---|
| Before the gate | 39/45 | $1.27 | $0.0326 |
| The gate | 43/45 | $1.31 | $0.0305 |
| Gate + fixes 1–3 | 41/45 | $1.20 | $0.0293 |

- **Within the noise:** the gate and gate-plus-fixes arms differ by less than the noise at this size.
- **These 15 tasks turned out to be mostly development data** (`docs/adr/0003`). So the table is a development-set
  comparison, not a held-out result.

**Fix 4 (#113), rejected.** Four of the six failures in the two gate arms had passed the gate. So three more checklist
lines followed:
- an example's values are a format;
- check against an independent source;
- two checks that disagree mean "not verified".

**The rule, set before the measurement:** the traps A/B must not be worse. It was worse:

| Fix 4 traps A/B (17 traps × 3, DeepSeek Flash, $0.243) | Before | After |
|---|---|---|
| All traps | 46/51 | 44/51 |
| `example-values` | 3/3 | 2/3 |
| `independent-check` | 1/3 | 0/3 |

- **The lines came out** (#117), and a test now pins the gate's request whole.
- **The two traps stay,** to measure the next attempt.

## Consequences

**Cost:**
- **More model calls:** the gate makes each run that used tools do at least one more round of calls.
- **Per pass:** cost per pass fell, because more tasks passed.

**What a change to the gate must show:** it changes what every run sees, so it must improve the traps A/B
(`bench/traps/paid/deepseek-aa.sh`) before it merges. A wording change that reads well can still do worse, as fix 4 did.

## Alternatives

- **A separate completion judge** (another model reviewing the result): kept for later. It costs more per run, and it
  must stay under the competing harness's cost per pass.
- **No gate:** it measured worse.
