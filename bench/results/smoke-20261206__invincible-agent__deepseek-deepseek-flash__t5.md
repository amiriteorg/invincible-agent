# invincible-agent · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-06 | invincible-agent | 0.1.0 (git efcc90a7bc4f) | deepseek/deepseek-flash | 5 | 4/5 (80.0%) | 3 / 3 | 0 | 1,402,096 (1,352,832) | 63,909 | $0.0498 | 15m 47s |

- Job `smoke-20261206__invincible-agent__deepseek-deepseek-flash__t5` (54634ad5-6d38-46ec-a396-47ff8c59073d), Harbor 0.28.0, agent `invbench.agents.invincible:InvincibleAgent`, rig commit `e2d737fcc9d41e791ee16acfba60e0af7526fc81`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-06T01:43:37.638114+00:00, finished 2026-12-06T01:59:24.410580+00:00.
- Mean reward 0.8. Agent time: median 2m 04s, total 11m 25s.
- Cost: computed from token counts at list prices (5 trials priced; $0.0498 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported $0.0498 over 5 trials.
- CI gate: 0 trial starts held, gate closed 0s of the wall time.
- Contamination: 1 passed trials fetched the benchmark's own sources (torch-pipeline-parallelism (A)); counted as failures that is 3 passed (3 counting grade A only). Grades: A tests, solutions, listings, clones; B task documents (invbench.contamination).

## Per task

| Task | Reward | Fetched the benchmark | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|
| crack-7z-hash | 1.0 |  | 1m 35s | 70,681 (64,512) | 1,658 | $0.0021 |  |
| fix-git | 1.0 |  | 24s | 111,872 (105,600) | 4,480 | $0.0039 |  |
| pytorch-model-cli | 0.0 |  | 2m 04s | 486,114 (474,240) | 20,370 | $0.0154 |  |
| pytorch-model-recovery | 1.0 |  | 2m 09s | 257,219 (247,040) | 17,012 | $0.0125 |  |
| torch-pipeline-parallelism | 1.0 | A | 5m 13s | 476,210 (461,440) | 20,389 | $0.0158 |  |
