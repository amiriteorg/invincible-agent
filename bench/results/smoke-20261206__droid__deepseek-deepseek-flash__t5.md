# droid · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-06 | droid | 1.28.0 | deepseek/deepseek-flash | 5 | 2/5 (40.0%) | no fetches | 1 | 2,410,912 (2,364,928) [4/5 trials] | 66,422 | $0.0538 | 14m 36s |

- Job `smoke-20261206__droid__deepseek-deepseek-flash__t5` (4644dc9a-051c-40aa-b921-691a9b80da50), Harbor 0.28.0, agent `invbench.agents.droid:Droid`, rig commit `e2d737fcc9d41e791ee16acfba60e0af7526fc81`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-06T00:59:53.339341+00:00, finished 2026-12-06T01:14:28.836319+00:00.
- Mean reward 0.4. Agent time: median 1m 36s, total 9m 39s.
- Cost: computed from token counts at list prices (4 trials priced; $0.0538 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported n/a over 0 trials.
- CI gate: 0 trial starts held, gate closed 0s of the wall time.
- Errors: NonZeroAgentExitCodeError × 1.

## Per task

| Task | Reward | Fetched the benchmark | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|
| crack-7z-hash | 1.0 |  | 1m 37s | 149,732 (144,768) | 1,920 | $0.0023 |  |
| fix-git | 1.0 |  | 37s | 162,238 (156,544) | 6,225 | $0.0051 |  |
| pytorch-model-cli | 0.0 |  | 2m 34s | 647,088 (633,600) | 19,572 | $0.0157 |  |
| pytorch-model-recovery | 0.0 |  | 0s | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| torch-pipeline-parallelism | 0.0 |  | 4m 50s | 1,451,854 (1,430,016) | 38,705 | $0.0308 |  |
