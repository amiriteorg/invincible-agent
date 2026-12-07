# opencode · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-07 | opencode | 2.4.5 | deepseek/deepseek-flash | 10 | 7/10 (70.0%) | no fetches | 4 | 18,834,826 (18,615,552) | 316,675 | $0.2787 | 40m 21s |

- Job `tb2-full-20261206-infra__opencode__deepseek-deepseek-flash__named10` (e9b4c48c-12a9-4018-b001-268fb65171bd), Harbor 0.28.0, agent `invbench.agents.opencode:OpenCode`, rig commit `dd190040f36108579d6587faff36f942905bd358`, host ultra, concurrency 2.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-07T11:41:57.045007+00:00, finished 2026-12-07T12:22:17.998336+00:00.
- Mean reward 0.7. Agent time: median 1m 28s, total 57m 08s.
- Cost: computed from token counts at list prices (10 trials priced; $0.2787 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported $0.2787 over 10 trials.
- CI gate: 3 trial starts held, gate closed 12m 00s of the wall time.
- Harness install: what it downloads from GitHub came from the rig's install cache (lock=19ea08d970bdc19d dir=/srv/invincible-bench/cache/install; bench/install-cache.json).
- Errors: AgentTimeoutError × 2, NonZeroAgentExitCodeError × 1, NetworkConnectionError × 1.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| gpt2-codegolf | 0.0 |  |  | 15m 00s | 1,542,962 (1,518,080) | 45,258 | $0.0354 | AgentTimeoutError |
| headless-terminal | 1.0 |  |  | 3m 37s | 1,907,120 (1,857,024) | 31,372 | $0.0319 | NonZeroAgentExitCodeError |
| hf-model-inference | 1.0 |  |  | 1m 01s | 77,008 (74,624) | 2,983 | $0.0024 |  |
| install-windows-3.11 | 1.0 |  |  | 17m 31s | 6,504,644 (6,426,752) | 63,071 | $0.0688 | NetworkConnectionError |
| kv-store-grpc | 1.0 |  |  | 29s | 95,006 (90,752) | 3,401 | $0.0030 |  |
| large-scale-text-editing | 1.0 |  |  | 1m 22s | 89,704 (87,040) | 6,171 | $0.0044 |  |
| largest-eigenval | 0.0 |  |  | 15m 00s | 8,047,166 (8,012,672) | 135,312 | $0.1104 | AgentTimeoutError |
| prove-plus-comm | 1.0 |  |  | 37s | 71,042 (65,152) | 3,268 | $0.0030 |  |
| pypi-server | 1.0 |  |  | 58s | 177,168 (168,960) | 8,014 | $0.0065 |  |
| pytorch-model-cli | 0.0 |  |  | 1m 33s | 323,006 (314,496) | 17,825 | $0.0129 |  |
