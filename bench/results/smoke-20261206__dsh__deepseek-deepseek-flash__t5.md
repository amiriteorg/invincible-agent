# dsh · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-06 | dsh | 0.2.2rc2 | deepseek/deepseek-flash | 5 | 3/5 (60.0%) | no fetches | 0 | 969,693 (925,824) | 70,791 | $0.0518 | 27m 44s |

- Job `smoke-20261206__dsh__deepseek-deepseek-flash__t5` (e4dc9bb2-c430-4699-9e12-12b7b430a94e), Harbor 0.28.0, agent `invbench.agents.dsh:DeepSeekHarness`, rig commit `e2d737fcc9d41e791ee16acfba60e0af7526fc81`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-06T01:01:23.646283+00:00, finished 2026-12-06T01:29:07.851984+00:00.
- Mean reward 0.6. Agent time: median 1m 36s, total 22m 41s.
- Cost: computed from token counts at list prices (5 trials priced; $0.0518 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported n/a over 0 trials.
- CI gate: 0 trial starts held, gate closed 0s of the wall time.
- Token counts of 5 runs recounted from dsh's own logs, one usage per model response: the adapter counted each response's usage twice (the message's and its stream's last chunk), and runs killed before the end had none.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| crack-7z-hash | 1.0 |  |  | 11m 40s | 100,402 (90,112) | 1,984 | $0.0030 |  |
| fix-git | 1.0 |  |  | 13s | 31,422 (25,728) | 1,454 | $0.0018 |  |
| pytorch-model-cli | 0.0 |  |  | 57s | 124,240 (115,968) | 9,776 | $0.0075 |  |
| pytorch-model-recovery | 1.0 |  |  | 1m 36s | 238,163 (226,944) | 16,323 | $0.0122 |  |
| torch-pipeline-parallelism | 0.0 |  |  | 8m 16s | 475,466 (467,072) | 41,254 | $0.0274 |  |
