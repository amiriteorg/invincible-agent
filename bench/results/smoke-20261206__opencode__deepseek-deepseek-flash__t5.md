# opencode · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-06 | opencode | 2.4.5 | deepseek/deepseek-flash | 5 | 4/5 (80.0%) | no fetches | 0 | 2,450,732 (2,409,344) | 76,183 | $0.0591 | 19m 52s |

- Job `smoke-20261206__opencode__deepseek-deepseek-flash__t5` (097245be-1fed-4301-b68c-a8263246a2fe), Harbor 0.28.0, agent `invbench.agents.opencode:OpenCode`, rig commit `e2d737fcc9d41e791ee16acfba60e0af7526fc81`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-06T00:46:03.233482+00:00, finished 2026-12-06T01:05:55.102098+00:00.
- Mean reward 0.8. Agent time: median 2m 30s, total 12m 37s.
- Cost: computed from token counts at list prices (5 trials priced; $0.0591 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported $0.0591 over 5 trials.
- CI gate: 0 trial starts held, gate closed 0s of the wall time.

## Per task

| Task | Reward | Fetched the benchmark | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|
| crack-7z-hash | 1.0 |  | 2m 30s | 119,250 (110,976) | 1,616 | $0.0025 |  |
| fix-git | 1.0 |  | 25s | 96,376 (90,624) | 4,581 | $0.0039 |  |
| pytorch-model-cli | 0.0 |  | 3m 23s | 603,729 (594,560) | 23,607 | $0.0173 |  |
| pytorch-model-recovery | 1.0 |  | 1m 04s | 179,955 (174,848) | 10,961 | $0.0079 |  |
| torch-pipeline-parallelism | 1.0 |  | 5m 15s | 1,451,422 (1,438,336) | 35,418 | $0.0275 |  |
