# droid · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-07 | droid | 1.28.0 | deepseek/deepseek-flash | 3 | 3/3 (100.0%) | no fetches | 0 | 2,886,360 (2,783,872) | 58,762 | $0.0590 | 22m 13s |

- Job `tb2-supp__droid__deepseek-deepseek-flash__named3` (26640493-7d00-48fe-95b8-a56c0d09f8bf), Harbor 0.28.0, agent `invbench.agents.droid:Droid`, rig commit `dd190040f36108579d6587faff36f942905bd358`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-07T10:45:35.493940+00:00, finished 2026-12-07T11:07:48.075204+00:00.
- Mean reward 1.0. Agent time: median 5m 29s, total 16m 29s.
- Cost: computed from token counts at list prices (3 trials priced; $0.0590 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported n/a over 0 trials.
- CI gate: 0 trial starts held, gate closed 0s of the wall time.
- Headless settings (INVBENCH_NONINTERACTIVE=1): droid exec --skip-permissions-unsafe (as always).

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| fix-ocaml-gc | 1.0 |  |  | 5m 29s | 1,077,796 (1,013,632) | 10,054 | $0.0187 |  |
| qemu-alpine-ssh | 1.0 |  |  | 5m 18s | 798,720 (780,928) | 22,523 | $0.0185 |  |
| qemu-startup | 1.0 |  |  | 5m 42s | 1,009,844 (989,312) | 26,185 | $0.0218 |  |
