# opencode · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-07 | opencode | 2.4.5 | deepseek/deepseek-flash | 3 | 2/3 (66.7%) | no fetches | 1 | 2,239,059 (2,162,560) | 31,932 | $0.0371 | 55m 57s |

- Job `tb2-supp__opencode__deepseek-deepseek-flash__named3` (0060dec7-5afd-41ed-ae32-233f92627c17), Harbor 0.28.0, agent `invbench.agents.opencode:OpenCode`, rig commit `dd190040f36108579d6587faff36f942905bd358`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-07T10:05:48.745838+00:00, finished 2026-12-07T11:01:45.691242+00:00.
- Mean reward 0.6667. Agent time: median 7m 11s, total 24m 36s.
- Cost: computed from token counts at list prices (3 trials priced; $0.0371 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported $0.0371 over 3 trials.
- CI gate: 0 trial starts held, gate closed 0s of the wall time.
- Host slots: 1 trial starts waited for one of the host's 4 task slots, 23m 07s of the wall time.
- Headless settings (INVBENCH_NONINTERACTIVE=1): websearch off (needs a provider account), all permissions allowed, question tool denied; Harbor's --auto.
- Harness install: what it downloads from GitHub came from the rig's install cache (lock=19ea08d970bdc19d dir=/srv/invincible-bench/cache/install; bench/install-cache.json).
- Errors: AgentTimeoutError × 1.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| fix-ocaml-gc | 1.0 |  |  | 7m 11s | 1,987,042 (1,919,744) | 12,814 | $0.0235 |  |
| qemu-alpine-ssh | 0.0 |  |  | 15m 00s | 116,156 (109,824) | 7,197 | $0.0056 | AgentTimeoutError |
| qemu-startup | 1.0 |  |  | 2m 25s | 135,861 (132,992) | 11,921 | $0.0080 |  |
