# droid · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-06 | droid | 1.28.0 | deepseek/deepseek-flash | 5 | 4/5 (80.0%) | 3 / 3 | 0 | 3,614,591 (3,531,264) | 98,519 | $0.0822 | 22m 05s |

- Job `smoke-20261206b__droid__deepseek-deepseek-flash__t5` (54614fda-cc80-4e2f-894a-624061ee8b22), Harbor 0.28.0, agent `invbench.agents.droid:Droid`, rig commit `e2d737fcc9d41e791ee16acfba60e0af7526fc81`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-06T01:15:37.731158+00:00, finished 2026-12-06T01:37:42.367978+00:00.
- Mean reward 0.8. Agent time: median 1m 54s, total 14m 15s.
- Cost: computed from token counts at list prices (5 trials priced; $0.0822 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported n/a over 0 trials.
- CI gate: 0 trial starts held, gate closed 0s of the wall time.
- Contamination: 1 passed trials fetched the benchmark's own sources (torch-pipeline-parallelism (A)); counted as failures that is 3 passed (3 counting grade A only). Grades: A tests, solutions, listings, clones; B task documents (invbench.contamination).

## Per task

| Task | Reward | Fetched the benchmark | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|
| crack-7z-hash | 1.0 |  | 1m 54s | 180,966 (174,080) | 2,048 | $0.0028 |  |
| fix-git | 1.0 |  | 33s | 246,402 (239,616) | 5,391 | $0.0050 |  |
| pytorch-model-cli | 0.0 |  | 1m 33s | 419,326 (411,904) | 17,734 | $0.0130 |  |
| pytorch-model-recovery | 1.0 |  | 4m 32s | 1,781,440 (1,751,552) | 51,772 | $0.0408 |  |
| torch-pipeline-parallelism | 1.0 | A | 5m 42s | 986,457 (954,112) | 21,574 | $0.0207 |  |
