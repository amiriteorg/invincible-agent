# invincible-agent · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-07 | invincible-agent | 0.1.0 (git 8262d1a2914b) | deepseek/deepseek-flash | 3 | 3/3 (100.0%) | no fetches | 0 | 2,772,437 (2,700,672) | 61,252 | $0.0556 | 1h 35m |

- Job `tb2-supp__invincible-agent__deepseek-deepseek-flash__named3` (87fadcdf-54cb-42b2-866d-82e83afb2216), Harbor 0.28.0, agent `invbench.agents.invincible:InvincibleAgent`, rig commit `dd190040f36108579d6587faff36f942905bd358`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-07T10:05:48.998173+00:00, finished 2026-12-07T11:41:02.891616+00:00.
- Mean reward 1.0. Agent time: median 5m 47s, total 17m 03s.
- Cost: computed from token counts at list prices (3 trials priced; $0.0556 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported $0.0556 over 3 trials.
- CI gate: 0 trial starts held, gate closed 0s of the wall time.
- Host slots: 1 trial starts waited for one of the host's 4 task slots, 1h 12m of the wall time.
- Headless settings (INVBENCH_NONINTERACTIVE=1): -p headless mode allows every action, --allow-outside (as always).
- Harness install: what it downloads from GitHub came from the rig's install cache (lock=19ea08d970bdc19d dir=/srv/invincible-bench/cache/install; bench/install-cache.json).

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| fix-ocaml-gc | 1.0 |  |  | 6m 50s | 1,808,489 (1,752,832) | 14,103 | $0.0221 |  |
| qemu-alpine-ssh | 1.0 |  |  | 4m 26s | 393,832 (385,152) | 17,393 | $0.0129 |  |
| qemu-startup | 1.0 |  |  | 5m 47s | 570,116 (562,688) | 29,756 | $0.0207 |  |
