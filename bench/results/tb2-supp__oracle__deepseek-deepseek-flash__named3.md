# oracle · no model · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-07 | oracle | 1.0.0 | none | 3 | 2/3 (66.7%) | no fetches | 0 | n/a | n/a | n/a | 6m 45s |

- Job `tb2-supp__oracle__deepseek-deepseek-flash__named3` (71846b13-b498-4a0e-aeeb-cefc5aebd114), Harbor 0.28.0, agent `oracle`, rig commit `dd190040f36108579d6587faff36f942905bd358`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-07T10:05:47.044943+00:00, finished 2026-12-07T10:12:32.346735+00:00.
- Mean reward 0.6667. Agent time: median 34s, total 1m 08s.
- Cost: computed from token counts at list prices (0 trials priced; n/a if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported n/a over 0 trials.
- CI gate: 0 trial starts held, gate closed 0s of the wall time.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| fix-ocaml-gc | 1.0 |  |  | 0s | n/a | n/a | n/a |  |
| qemu-alpine-ssh | 0.0 |  |  | 35s | n/a | n/a | n/a |  |
| qemu-startup | 1.0 |  |  | 33s | n/a | n/a | n/a |  |
