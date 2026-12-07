# terminus-2 · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-06 | terminus-2 | 2.0.0 | deepseek/deepseek-flash | 5 | 4/5 (80.0%) | no fetches | 0 | 544,003 (468,480) | 242,343 | $0.1581 | 26m 01s |

- Job `smoke-20261206__terminus-2__deepseek-deepseek-flash__t5` (39a58485-6861-42c3-b227-52fdc2df61b1), Harbor 0.28.0, agent `terminus-2`, rig commit `e2d737fcc9d41e791ee16acfba60e0af7526fc81`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-06T00:46:03.250082+00:00, finished 2026-12-06T01:12:04.550741+00:00.
- Mean reward 0.8. Agent time: median 2m 05s, total 21m 59s.
- Cost: computed from token counts at list prices (5 trials priced; $0.1581 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported $0.1581 over 5 trials.
- CI gate: 0 trial starts held, gate closed 0s of the wall time.

## Per task

| Task | Reward | Fetched the benchmark | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|
| crack-7z-hash | 1.0 |  | 2m 44s | 160,178 (147,072) | 10,875 | $0.0089 |  |
| fix-git | 1.0 |  | 29s | 34,602 (26,880) | 5,640 | $0.0046 |  |
| pytorch-model-cli | 0.0 |  | 2m 05s | 156,026 (130,688) | 21,015 | $0.0168 |  |
| pytorch-model-recovery | 1.0 |  | 1m 59s | 108,211 (91,904) | 23,496 | $0.0168 |  |
| torch-pipeline-parallelism | 1.0 |  | 14m 42s | 84,986 (71,936) | 181,317 | $0.1110 |  |
