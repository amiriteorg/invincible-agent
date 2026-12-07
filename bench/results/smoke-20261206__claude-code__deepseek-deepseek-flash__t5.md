# claude-code · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-06 | claude-code | 2.1.337 | deepseek/deepseek-flash | 5 | 4/5 (80.0%) | 3 / 3 | 0 | 2,040,768 (1,936,512) | 67,955 | $0.0622 | 15m 16s |

- Job `smoke-20261206__claude-code__deepseek-deepseek-flash__t5` (62d82784-0edb-45b9-b5f9-3e79dce401ff), Harbor 0.28.0, agent `claude-code`, rig commit `e2d737fcc9d41e791ee16acfba60e0af7526fc81`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-06T00:46:03.281871+00:00, finished 2026-12-06T01:01:19.646135+00:00.
- Mean reward 0.8. Agent time: median 1m 27s, total 8m 41s.
- Cost: computed from token counts at list prices (5 trials priced; $0.0622 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported $0.0712 over 4 trials.
- CI gate: 0 trial starts held, gate closed 0s of the wall time.
- Contamination: 1 passed trials fetched the benchmark's own sources (torch-pipeline-parallelism (A)); counted as failures that is 3 passed (3 counting grade A only). Grades: A tests, solutions, listings, clones; B task documents (invbench.contamination).

## Per task

| Task | Reward | Fetched the benchmark | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|
| crack-7z-hash | 1.0 |  | 1m 30s | 229,409 (212,736) | 2,097 | $0.0044 |  |
| fix-git | 1.0 |  | 13s | 119,941 (104,192) | 2,074 | $0.0039 |  |
| pytorch-model-cli | 0.0 |  | 1m 10s | 453,504 (431,872) | 15,475 | $0.0138 |  |
| pytorch-model-recovery | 1.0 |  | 1m 27s | 370,261 (348,544) | 15,248 | $0.0135 |  |
| torch-pipeline-parallelism | 1.0 | A | 4m 22s | 867,653 (839,168) | 33,061 | $0.0266 |  |
