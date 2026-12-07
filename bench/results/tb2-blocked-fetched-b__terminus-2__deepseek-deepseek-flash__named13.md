# terminus-2 · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-07 | terminus-2 | 2.0.0 | deepseek/deepseek-flash | 13 | 3/13 (23.1%) | no fetches | 3 | 12,038,418 (11,550,720) | 1,308,226 | $0.8927 | 4h 47m |

- Job `tb2-blocked-fetched-b__terminus-2__deepseek-deepseek-flash__named13` (cc5ef4a4-1731-4f66-8737-107bbaf4be10), Harbor 0.28.0, agent `terminus-2`, rig commit `c535d04c920d614e25d9d602ea744a01eccc74cf`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-07T13:55:26.136567+00:00, finished 2026-12-07T18:42:59.868827+00:00.
- Mean reward 0.2308. Agent time: median 10m 43s, total 2h 24m.
- Cost: computed from token counts at list prices (13 trials priced; $0.8927 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported $0.8927 over 13 trials.
- CI gate: 3 trial starts held, gate closed 26m 03s of the wall time.
- Host slots: 11 trial starts waited for one of the host's 4 task slots, 1h 45m of the wall time.
- The benchmark's sources were blocked (filter-config=c125d8c0b6488e43 ca-sha256=4C:E3:F7:26:4D:99:A6:75:4D:17:9D:E0:BD:F5:4B:7F:E3:B0:72:D3:26:C5:4E:EA:85:5C:D9:8C:FF:3D:A4:7F roots=certifi-2026.11.20:bb92c6ac31c92f4f image=nginx:1.30.6-alpine). Requests to them refused: 0, in 0 trials.
- Blocked-run settings: search: no search tool; all its web access leaves from the container, through the filter. Names inside the container: Harbor's own instruction and key handling, which never named the rig; filter CA egress-proxy.crt, public roots egress-roots.pem, trust bundle egress-bundle.pem, start script /usr/local/sbin/task-init.
- Headless settings (INVBENCH_NONINTERACTIVE=1): no permission system (as always).
- Errors: AgentTimeoutError × 3.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| count-dataset-tokens | 1.0 |  | 0 | 5m 20s | 263,907 (240,768) | 36,782 | $0.0263 |  |
| dna-insert | 0.0 |  | 0 | 4m 53s | 65,153 (53,760) | 49,208 | $0.0314 |  |
| extract-elf | 0.0 |  | 0 | 10m 43s | 338,002 (310,912) | 117,603 | $0.0756 |  |
| extract-moves-from-video | 0.0 |  | 0 | 30m 00s | 3,283,597 (3,211,136) | 133,185 | $0.1004 | AgentTimeoutError |
| filter-js-from-html | 0.0 |  | 0 | 15m 36s | 397,626 (363,904) | 186,185 | $0.1179 |  |
| headless-terminal | 1.0 |  | 0 | 1m 47s | 29,051 (22,656) | 20,067 | $0.0131 |  |
| install-windows-3.11 | 0.0 |  | 0 | 19m 04s | 3,319,031 (3,225,216) | 157,335 | $0.1181 |  |
| mteb-leaderboard | 0.0 |  | 0 | 1m 24s | 182,891 (157,312) | 11,596 | $0.0113 |  |
| mteb-retrieve | 0.0 |  | 0 | 41s | 14,824 (11,264) | 5,132 | $0.0036 |  |
| raman-fitting | 0.0 |  | 0 | 15m 00s | 659,358 (599,168) | 154,355 | $0.1034 | AgentTimeoutError |
| torch-pipeline-parallelism | 0.0 |  | 0 | 15m 00s | 129,048 (109,952) | 167,982 | $0.1040 | AgentTimeoutError |
| torch-tensor-parallelism | 1.0 |  | 0 | 5m 05s | 31,069 (22,528) | 61,132 | $0.0380 |  |
| video-processing | 0.0 |  | 0 | 19m 25s | 3,324,861 (3,222,144) | 207,664 | $0.1497 |  |
