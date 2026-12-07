# droid · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-07 | droid | 1.28.0 | deepseek/deepseek-flash | 8 | 7/8 (87.5%) | 5 / 5 | 3 | 19,519,647 (19,136,640) [5/8 trials] | 275,556 | $0.4851 | 1h 21m |

- Job `tb2-full-20261206-infra__droid__deepseek-deepseek-flash__named8` (d514d94a-50dc-40ed-b997-438ca2e7e7b7), Harbor 0.28.0, agent `invbench.agents.droid:Droid`, rig commit `6599b6c65dd3f3a1c0218cc65a54208bd31b1a46`, host ultra, concurrency 2.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-07T05:20:16.345109+00:00, finished 2026-12-07T06:41:45.092133+00:00.
- Mean reward 0.875. Agent time: median 12m 47s, total 2h 24m.
- Cost: computed from token counts at list prices (5 trials priced; $0.2802 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported n/a over 0 trials.
- CI gate: 1 trial starts held, gate closed 1m 00s of the wall time.
- Host slots: 3 trial starts waited for one of the host's 4 task slots, 7m 11s of the wall time.
- 5 trials ran (at least partly) in the model provider's peak window, at peak prices and possibly slower service; marked † in the table.
- Contamination: 2 passed trials fetched the benchmark's own sources (torch-pipeline-parallelism (A), video-processing (A)); counted as failures that is 5 passed (5 counting grade A only). Grades: A tests, solutions, listings, clones; B task documents (invbench.contamination).
- Errors: AgentTimeoutError × 3.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| torch-pipeline-parallelism | 1.0 | A |  | 10m 14s | 6,058,146 (5,946,624) | 67,799 | $0.0752 |  |
| torch-tensor-parallelism | 1.0 |  |  | 15m 00s | n/a | n/a | n/a | AgentTimeoutError |
| train-fasttext | 0.0 |  |  | 1h 00m † | n/a | n/a | n/a | AgentTimeoutError |
| tune-mjcf | 1.0 |  |  | 15m 00s | n/a | n/a | n/a | AgentTimeoutError |
| video-processing | 1.0 | A |  | 10m 34s † | 5,351,326 (5,179,904) | 62,866 | $0.1579 |  |
| vulnerable-secret | 1.0 |  |  | 23s † | 186,600 (164,480) | 2,521 | $0.0106 |  |
| winning-avg-corewars | 1.0 |  |  | 28m 22s † | 7,518,059 (7,444,096) | 95,887 | $0.1819 |  |
| write-compressor | 1.0 |  |  | 4m 40s † | 405,516 (401,536) | 46,483 | $0.0594 |  |
