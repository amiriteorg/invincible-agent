# terminus-2 · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-07 | terminus-2 | 2.0.0 | deepseek/deepseek-flash | 3 | 3/3 (100.0%) | no fetches | 0 | 1,712,539 (1,618,944) | 106,205 | $0.0826 | 26m 22s |

- Job `tb2-supp__terminus-2__deepseek-deepseek-flash__named3` (d61fbb02-2aba-477d-a985-15bcd87ce0f7), Harbor 0.28.0, agent `terminus-2`, rig commit `dd190040f36108579d6587faff36f942905bd358`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-07T11:01:50.235674+00:00, finished 2026-12-07T11:28:12.394629+00:00.
- Mean reward 1.0. Agent time: median 6m 27s, total 17m 07s.
- Cost: computed from token counts at list prices (3 trials priced; $0.0826 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported $0.0826 over 3 trials.
- CI gate: 1 trial starts held, gate closed 2m 00s of the wall time.
- Host slots: 1 trial starts waited for one of the host's 4 task slots, 1m 30s of the wall time.
- Headless settings (INVBENCH_NONINTERACTIVE=1): no permission system (as always).

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| fix-ocaml-gc | 1.0 |  |  | 7m 17s | 964,495 (919,936) | 25,918 | $0.0250 |  |
| qemu-alpine-ssh | 1.0 |  |  | 3m 24s | 225,782 (205,440) | 21,465 | $0.0165 |  |
| qemu-startup | 1.0 |  |  | 6m 27s | 522,262 (493,568) | 58,822 | $0.0411 |  |
