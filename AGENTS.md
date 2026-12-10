# AGENTS.md

Instructions for agents (and people) changing this repository. It applies the owner's engineering standard
(https://invincible.run/AGENTS.md) to this repo. Where the two differ, this file is the narrower and wins here.

## What this is

**Invincible-agent** is a coding-agent harness: give it a task and a repository, and it plans, edits, runs and checks
its work. It is published to npm as `invincible-agent`. The repo holds:

- **`src/`:** the agent, as TypeScript run directly by Node (type stripping) and built to `dist/` for npm.
  - **The CLI:** `src/cli.ts`. A headless run is `-p "<task>"`; `invincible-agent acp` speaks the Agent Client Protocol.
  - **The loop:** `src/agent/`. The tools are in `src/tools/`, the providers in `src/providers/`.
- **`test/`:** the agent's tests (`node --test`). `test/helpers/fake-model.ts` stands in for a model; no test calls a
  real one.
- **`bench/`:** the benchmark rig, in Python and shell, plus the traps, the metering proxy and the splits. It isn't
  shipped.
- **`docs/`:** design notes, and the decisions in `docs/adr/`.

## Commands

- **Set up:** `npm ci --ignore-scripts`. Node `>=22.18`.
- **The quality gate:** `npm run check`. It runs build, lint, format check, typecheck, then the tests, with the published
  bin's test required. Run it before saying a change is done.
- **Pieces of the gate:** `npm run build`, `npm run lint`, `npm run format` (writes) or `npm run format:check`,
  `npm run typecheck`, `npm test`.
- **One test file:** `node --test test/<name>.test.ts`. Add `--test-name-pattern "<text>"` for one test.
- **The packed artifact:** `npm run test:packed`, after `npm run build`. It packs, installs as a user would, and runs
  the installed bin.
- **The bench's Python tests:** `python3 -I bench/run_tests.py`, or `python3 -m unittest discover -s bench/tests`.
  Without Harbor, many skip, and the runner says which.
- **Golden requests:** `UPDATE_GOLDEN=1 node --test test/golden-requests.test.ts` rewrites `test/golden/requests/` after
  a deliberate change to what a model is sent.

## Rules

**Changing code:**
- **Behaviour changes start red.** Write a test that fails without the change, show it failing, then make it pass. Bug
  fixes reproduce the bug first.
- **Never weaken a gate to get green.** Don't delete or loosen tests, skip checks, or turn off lint rules without a
  stated reason. A flaky test is fixed at its cause, never retried.
- **Keep each PR to one idea, the smallest change.** No drive-by refactors.
- **PR descriptions state:** problem, solution, scope, the ADR if any, risks, compatibility, evidence (commands and their
  results) and rollback.
- **Dependencies:** avoid new ones, and justify any in an ADR. Pin exact versions, and prefer releases at least two weeks
  old. Pin GitHub Actions by commit SHA.

**Branches and review:**
- **Branches:** never push to `main` or force-push. Update a branch by merging `main` into it.
- **Owner review:** changes to `.github/`, to the release tooling or to dependency manifests are the owner's to review.
  A pull request runs its own copy of the workflows, so CI can't vouch for them.

**Contracts** are the CLI's options, its exit codes, the `--json` events, and the ACP behaviour (README, "The contract"
and "ACP"):
- change them only on purpose, with tests;
- record agent-facing changes in `CHANGELOG.md` under Unreleased (bench changes don't go there).

**The prompt:**
- **Measure before merging.** A change to what the model sees (prompt, tool descriptions, the done-gate's wording) is
  measured on the traps (`bench/traps`) before it merges. Fix 4 was reverted on that evidence (`docs/adr/0002`).
- **Nothing benchmark-specific in `src/`:** no task names, answers or checker details. The rig's concerns (network,
  contamination, re-runs) stay in `bench/`.

**Secrets and public data:**
- **Secrets** never enter the repo, logs, argv or fixtures. Test keys are plain placeholders: made-up keys in a real
  format trip GitHub's push protection.
- **The repo is public.** No benchmark answers, checker literals or trial transcripts. Mining notes stay private.

**Benchmarks:**
- **Held-out data:** never read the trials of the SWE-bench Verified sample in `bench/splits/swebv-heldout.json` before
  the head-to-head's report. TB2 is a development set (`bench/splits/tb2-2.0.json`). See `docs/adr/0003`.
- **Paid model runs** go through `bench/`'s scripts and the metering proxy, and the maintainer runs them. Keys only
  through the proxy.

**How you work:**
- **Evidence:** claim only what you ran, quoting the command and its result. Report skipped checks and their reasons.
  Label what you didn't measure as inferred.
- **Shared checkouts:** other agents may be working here. Use your own branch or worktree, stage explicit paths
  (never `git add -A`), and touch only your own files and processes.

## Releases

See `RELEASING.md`: a `v*.*.*` tag on `main` publishes through `.github/workflows/release.yml` by trusted publishing
(`docs/adr/0004`). Security reports: `SECURITY.md`.
