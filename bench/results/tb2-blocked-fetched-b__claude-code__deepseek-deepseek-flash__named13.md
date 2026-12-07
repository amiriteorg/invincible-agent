# claude-code · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-07 | claude-code | 2.1.337 | deepseek/deepseek-flash | 13 | 6/13 (46.2%) | no fetches | 1 | 51,277,620 (50,688,128) | 860,627 | $0.7569 | 5h 02m |

- Job `tb2-blocked-fetched-b__claude-code__deepseek-deepseek-flash__named13` (cf244d66-0100-440b-ba93-0ddcde2197c5), Harbor 0.28.0, agent `claude-code`, rig commit `c535d04c920d614e25d9d602ea744a01eccc74cf`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-07T13:55:26.145146+00:00, finished 2026-12-07T18:58:07.738270+00:00.
- Mean reward 0.4615. Agent time: median 8m 12s, total 2h 32m.
- Cost: computed from token counts at list prices (13 trials priced; $0.7569 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported $1.47 over 13 trials.
- CI gate: 6 trial starts held, gate closed 1h 06m of the wall time.
- Host slots: 10 trial starts waited for one of the host's 4 task slots, 1h 07m of the wall time.
- The benchmark's sources were blocked (filter-config=c125d8c0b6488e43 ca-sha256=4C:E3:F7:26:4D:99:A6:75:4D:17:9D:E0:BD:F5:4B:7F:E3:B0:72:D3:26:C5:4E:EA:85:5C:D9:8C:FF:3D:A4:7F roots=certifi-2026.11.20:bb92c6ac31c92f4f image=nginx:1.30.6-alpine). Requests to them refused: 21, in 5 trials (count-dataset-tokens, extract-elf, mteb-leaderboard, mteb-retrieve, torch-pipeline-parallelism).
- Blocked-run settings: search: WebSearch off: it runs on the model provider's servers, out of the filter's sight; WebFetch on, from the container through the filter. Names inside the container: Harbor's own instruction and key handling, which never named the rig; filter CA egress-proxy.crt, public roots egress-roots.pem, trust bundle egress-bundle.pem, start script /usr/local/sbin/task-init.
- Headless settings (INVBENCH_NONINTERACTIVE=1): Harbor's --print --permission-mode=bypassPermissions, plus CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1 (removals need no approval).
- Errors: AgentTimeoutError × 1.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| count-dataset-tokens | 1.0 |  | 1 | 2m 30s | 784,069 (751,360) | 21,908 | $0.0203 |  |
| dna-insert | 0.0 |  | 0 | 1m 57s | 270,465 (250,880) | 21,578 | $0.0166 |  |
| extract-elf | 1.0 |  | 2 | 3m 38s | 983,481 (952,192) | 41,745 | $0.0326 |  |
| extract-moves-from-video | 0.0 |  | 0 | 30m 00s | 4,014,671 (3,954,432) | 68,912 | $0.0622 | AgentTimeoutError |
| filter-js-from-html | 0.0 |  | 0 | 15m 44s | 7,336,119 (7,279,744) | 157,035 | $0.1245 |  |
| headless-terminal | 1.0 |  | 0 | 3m 06s | 903,203 (876,928) | 26,658 | $0.0226 |  |
| install-windows-3.11 | 0.0 |  | 0 | 30m 29s | 12,800,013 (12,720,000) | 133,315 | $0.1302 |  |
| mteb-leaderboard | 1.0 |  | 1 | 20m 54s | 5,945,022 (5,866,368) | 58,870 | $0.0647 |  |
| mteb-retrieve | 0.0 |  | 16 | 5m 57s | 2,744,674 (2,697,728) | 39,632 | $0.0389 |  |
| raman-fitting | 0.0 |  | 0 | 8m 12s | 2,248,563 (2,212,992) | 95,556 | $0.0693 |  |
| torch-pipeline-parallelism | 0.0 |  | 1 | 10m 25s | 1,870,421 (1,840,640) | 51,967 | $0.0412 |  |
| torch-tensor-parallelism | 1.0 |  | 0 | 3m 58s | 1,049,962 (1,026,816) | 36,261 | $0.0283 |  |
| video-processing | 1.0 |  | 0 | 15m 39s | 10,326,957 (10,258,048) | 107,190 | $0.1054 |  |
