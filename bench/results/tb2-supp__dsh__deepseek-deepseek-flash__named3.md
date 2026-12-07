# dsh · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-07 | dsh | 0.2.2rc2 | deepseek/deepseek-flash | 3 | 2/3 (66.7%) | no fetches | 0 | 1,893,876 (1,816,320) | 35,952 | $0.0387 | 34m 00s |

- Job `tb2-supp__dsh__deepseek-deepseek-flash__named3` (afc0358c-4195-4a05-bec4-2106491b0562), Harbor 0.28.0, agent `invbench.agents.dsh:DeepSeekHarness`, rig commit `dd190040f36108579d6587faff36f942905bd358`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-07T11:07:52.701267+00:00, finished 2026-12-07T11:41:52.250700+00:00.
- Mean reward 0.6667. Agent time: median 5m 38s, total 17m 07s.
- Cost: computed from token counts at list prices (3 trials priced; $0.0387 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported n/a over 0 trials.
- CI gate: 2 trial starts held, gate closed 5m 00s of the wall time.
- Host slots: 2 trial starts waited for one of the host's 4 task slots, 5m 31s of the wall time.
- Headless settings (INVBENCH_NONINTERACTIVE=1): sdk-minimal profile: danger-full-access, no approval requests, no question tool (as always).

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| fix-ocaml-gc | 1.0 |  |  | 7m 58s | 616,083 (579,456) | 7,459 | $0.0117 |  |
| qemu-alpine-ssh | 1.0 |  |  | 5m 38s | 952,990 (933,632) | 18,384 | $0.0167 |  |
| qemu-startup | 0.0 |  |  | 3m 31s | 324,803 (303,232) | 10,109 | $0.0102 |  |
