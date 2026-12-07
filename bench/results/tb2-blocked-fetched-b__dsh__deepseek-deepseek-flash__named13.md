# dsh · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-07 | dsh | 0.2.2rc2 | deepseek/deepseek-flash | 13 | 7/13 (53.8%) | no fetches | 1 | 38,171,584 (37,516,927) | 510,952 | $0.5173 | 4h 06m |

- Job `tb2-blocked-fetched-b__dsh__deepseek-deepseek-flash__named13` (69d9744e-24eb-4fb3-97a8-fe9d1ede8374), Harbor 0.28.0, agent `invbench.agents.dsh:DeepSeekHarness`, rig commit `c535d04c920d614e25d9d602ea744a01eccc74cf`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-07T13:55:26.151005+00:00, finished 2026-12-07T18:01:45.018783+00:00.
- Mean reward 0.5385. Agent time: median 6m 26s, total 1h 44m.
- Cost: computed from token counts at list prices (13 trials priced; $0.5173 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported n/a over 0 trials.
- CI gate: 7 trial starts held, gate closed 37m 05s of the wall time.
- Host slots: 12 trial starts waited for one of the host's 4 task slots, 1h 32m of the wall time.
- The benchmark's sources were blocked (filter-config=c125d8c0b6488e43 ca-sha256=4C:E3:F7:26:4D:99:A6:75:4D:17:9D:E0:BD:F5:4B:7F:E3:B0:72:D3:26:C5:4E:EA:85:5C:D9:8C:FF:3D:A4:7F roots=certifi-2026.11.20:bb92c6ac31c92f4f image=nginx:1.30.6-alpine). Requests to them refused: 18, in 3 trials (extract-elf, mteb-leaderboard, torch-pipeline-parallelism).
- Blocked-run settings: search: no search tool; all its web access leaves from the container, through the filter. Names inside the container: instruction file /tmp/task.txt, key variable MODEL_API_KEY; filter CA egress-proxy.crt, public roots egress-roots.pem, trust bundle egress-bundle.pem, start script /usr/local/sbin/task-init.
- Headless settings (INVBENCH_NONINTERACTIVE=1): sdk-minimal profile: danger-full-access, no approval requests, no question tool (as always).
- Errors: AgentTimeoutError × 1.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| count-dataset-tokens | 1.0 |  | 0 | 2m 19s | 886,075 (842,368) | 16,124 | $0.0188 |  |
| dna-insert | 1.0 |  | 0 | 7m 11s | 176,441 (167,167) | 20,476 | $0.0142 |  |
| extract-elf | 1.0 |  | 9 | 6m 26s | 2,303,054 (2,250,112) | 50,108 | $0.0448 |  |
| extract-moves-from-video | 0.0 |  | 0 | 30m 00s | 10,812,111 (10,678,016) | 65,959 | $0.0917 | AgentTimeoutError |
| filter-js-from-html | 0.0 |  | 0 | 5m 15s | 825,517 (817,408) | 57,675 | $0.0383 |  |
| headless-terminal | 1.0 |  | 0 | 55s | 36,589 (33,920) | 7,496 | $0.0050 |  |
| install-windows-3.11 | 0.0 |  | 0 | 12m 46s | 5,870,118 (5,799,680) | 50,200 | $0.0581 |  |
| mteb-leaderboard | 1.0 |  | 8 | 8m 42s | 7,986,694 (7,862,016) | 34,103 | $0.0628 |  |
| mteb-retrieve | 1.0 |  | 0 | 7m 42s | 173,151 (158,592) | 9,134 | $0.0081 |  |
| raman-fitting | 0.0 |  | 0 | 12m 00s | 5,639,086 (5,510,912) | 92,088 | $0.0910 |  |
| torch-pipeline-parallelism | 0.0 |  | 1 | 4m 04s | 614,593 (603,776) | 46,530 | $0.0314 |  |
| torch-tensor-parallelism | 0.0 |  | 0 | 1m 10s | 83,619 (78,336) | 11,605 | $0.0080 |  |
| video-processing | 1.0 |  | 0 | 6m 22s | 2,764,536 (2,714,624) | 49,454 | $0.0453 |  |
