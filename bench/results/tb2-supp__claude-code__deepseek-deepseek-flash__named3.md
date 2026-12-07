# claude-code · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-07 | claude-code | 2.1.337 | deepseek/deepseek-flash | 3 | 2/3 (66.7%) | no fetches | 1 | 9,028,675 (8,856,960) | 107,826 | $0.1170 | 39m 42s |

- Job `tb2-supp__claude-code__deepseek-deepseek-flash__named3` (0a5deb8c-18b2-47bf-9121-7403034e2407), Harbor 0.28.0, agent `claude-code`, rig commit `dd190040f36108579d6587faff36f942905bd358`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-07T10:05:48.646275+00:00, finished 2026-12-07T10:45:30.997350+00:00.
- Mean reward 0.6667. Agent time: median 10m 50s, total 33m 11s.
- Cost: computed from token counts at list prices (3 trials priced; $0.1170 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported $0.1958 over 3 trials.
- CI gate: 0 trial starts held, gate closed 0s of the wall time.
- Headless settings (INVBENCH_NONINTERACTIVE=1): Harbor's --print --permission-mode=bypassPermissions, plus CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1 (removals need no approval).
- Errors: AgentTimeoutError × 1.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| fix-ocaml-gc | 1.0 |  |  | 7m 20s | 3,087,121 (3,007,744) | 22,995 | $0.0347 |  |
| qemu-alpine-ssh | 1.0 |  |  | 10m 50s | 3,688,370 (3,626,624) | 39,905 | $0.0441 |  |
| qemu-startup | 0.0 |  |  | 15m 00s | 2,253,184 (2,222,592) | 44,926 | $0.0382 | AgentTimeoutError |
