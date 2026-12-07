# goose · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-07 | goose | v1.61.1 | deepseek/deepseek-flash | 3 | 3/3 (100.0%) | no fetches | 0 | 3,953,745 (3,856,640) | 58,977 | $0.0615 | 1h 25m |

- Job `tb2-supp__goose__deepseek-deepseek-flash__named3` (43b8f1ac-5ed5-41ae-acd1-a4b0da2d8d95), Harbor 0.28.0, agent `invbench.agents.goose:Goose`, rig commit `dd190040f36108579d6587faff36f942905bd358`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-07T10:12:36.396230+00:00, finished 2026-12-07T11:37:58.624257+00:00.
- Mean reward 1.0. Agent time: median 5m 11s, total 20m 30s.
- Cost: computed from token counts at list prices (3 trials priced; $0.0615 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported $0.0615 over 3 trials.
- CI gate: 1 trial starts held, gate closed 1m 01s of the wall time.
- Host slots: 2 trial starts waited for one of the host's 4 task slots, 57m 44s of the wall time.
- Headless settings (INVBENCH_NONINTERACTIVE=1): GOOSE_MODE=auto (its default, now explicit).
- Harness install: what it downloads from GitHub came from the rig's install cache (lock=19ea08d970bdc19d dir=/srv/invincible-bench/cache/install; bench/install-cache.json).

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| fix-ocaml-gc | 1.0 |  |  | 10m 58s | 2,379,169 (2,317,568) | 21,205 | $0.0289 |  |
| qemu-alpine-ssh | 1.0 |  |  | 4m 22s | 458,995 (448,512) | 14,719 | $0.0117 |  |
| qemu-startup | 1.0 |  |  | 5m 11s | 1,115,581 (1,090,560) | 23,053 | $0.0209 |  |
