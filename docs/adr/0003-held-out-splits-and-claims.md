# 0003. Held-out splits, and what a claim may rest on

- **Status:** accepted
- **Date:** 2026-12-10

## Context

A claim that Invincible-agent is best means something only on tasks nobody read while shaping it. Picking which tasks
count after seeing the results biases the claim.

The repo's own records show how much of Terminal-Bench 2.0 was read:
- **IA's failures:** on 6 Dec, the failure analysis read IA's trials of all 16 tasks it failed.
- **The passes:** a contamination review read, turn by turn, the trials of the 66 tasks both IA and Claude Code passed
  (`bench/results/tb2-full-20261206.md:88`).
- **Later reads:** run 1's failures and the 9 Dec mining.

**14 of the 15 tasks the 9 Dec batches used to choose between versions were among them.**

## Decision

The splits are fixed in `bench/splits/` before any head-to-head result. Their tests are `test/tb2-splits.test.ts` and
`test/swebv-heldout.test.ts`.

**Terminal-Bench 2.0, a development set** (`tb2-2.0.json`):
- **The lists:** 87 tasks `dev` and 2 `heldout`. `selected` holds 1 and `untouched` 1.
- **Who counts as dev:** every task whose trials or failures were read while IA was shaped is `dev`, each with where
  (`dev_where`). When unsure, a task counts as dev.
- **How it's reported:** as a development-set comparison. No "best" is claimed on it.

**SWE-bench Verified, the held-out sample** (`swebv-heldout.json`). "Best" rests on it.
- **The draw:** 100 of the 500 tasks, drawn on 10 Dec.
- **Taken out first,** 21 tasks: the oracle runs' 20, and the one task named elsewhere in the repo
  (`django__django-14089`).
- **The seed:** `sha256("swebv-heldout-2026-12-10")`. Each candidate's key is `sha256(seed + "\n" + id)`, and the sample
  is the 100 smallest keys. A test redraws it.
- **The rule:** nobody reads these 100 tasks' trials before the head-to-head's report. That means no transcripts, no
  verifier output, no per-task results beyond the report's totals.

**The report:** `bench/h2h_report.py` reads these files. A benchmark with fewer than 30 held-out tasks, as TB2 has, gets
"development-set comparison" in place of "best".

## Consequences

- **TB2 numbers** are reported as development-set comparisons, including the 9 Dec ones (`docs/adr/0002`).
- **The sample loses its value** if anyone opens its trials early. `AGENTS.md` says so for agents.
- **A later held-out set** must be drawn the same way: before any result, by a seed written down, after excluding
  everything already read.
- **The draw's mix:** taken as it fell. It has no xarray task, although xarray is about 4% of the dataset, and it wasn't
  redrawn.

## Alternatives

- **Treat as held out the TB2 tasks not named in any write-up** (41 dev, 48 held out). Rejected: 46 of those 48 were
  read turn by turn on 6 Dec.
- **Stratify the SWE-bench sample by repository.** Not chosen when it was drawn; a stratified draw now would be chosen
  after the fact.
