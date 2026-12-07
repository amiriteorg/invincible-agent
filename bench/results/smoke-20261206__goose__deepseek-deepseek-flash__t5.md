# goose · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-06 | goose | v1.61.1 | deepseek/deepseek-flash | 5 | 4/5 (80.0%) | 3 / 3 | 0 | 1,025,159 (982,912) | 49,121 | $0.0388 | 13m 44s |

- Job `smoke-20261206__goose__deepseek-deepseek-flash__t5` (bf64b3c9-3f36-4631-94cc-85dd8cc35a7a), Harbor 0.28.0, agent `goose`, rig commit `e2d737fcc9d41e791ee16acfba60e0af7526fc81`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-06T00:46:03.227504+00:00, finished 2026-12-06T00:59:47.339634+00:00.
- Mean reward 0.8. Agent time: median 1m 58s, total 9m 21s.
- Cost: computed from token counts at list prices (5 trials priced; $0.0388 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported $0.0388 over 5 trials.
- CI gate: 0 trial starts held, gate closed 0s of the wall time.
- Contamination: 1 passed trials fetched the benchmark's own sources (torch-pipeline-parallelism (A)); counted as failures that is 3 passed (3 counting grade A only). Grades: A tests, solutions, listings, clones; B task documents (invbench.contamination).

## Per task

| Task | Reward | Fetched the benchmark | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|
| crack-7z-hash | 1.0 |  | 1m 57s | 66,089 (60,800) | 1,504 | $0.0019 |  |
| fix-git | 1.0 |  | 19s | 70,294 (65,280) | 3,341 | $0.0030 |  |
| pytorch-model-cli | 0.0 |  | 1m 46s | 169,056 (163,968) | 9,457 | $0.0069 |  |
| pytorch-model-recovery | 1.0 |  | 2m 06s | 364,340 (356,736) | 23,391 | $0.0162 |  |
| torch-pipeline-parallelism | 1.0 | A | 3m 12s | 355,380 (336,128) | 11,428 | $0.0108 |  |
