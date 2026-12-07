# droid · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-07 | droid | 1.28.0 | deepseek/deepseek-flash | 13 | 7/13 (53.8%) | no fetches | 3 | 45,096,583 (44,322,304) [10/13 trials] | 580,408 | $0.5974 | 5h 04m |

- Job `tb2-blocked-fetched-b__droid__deepseek-deepseek-flash__named13` (ce2454a5-7227-40dd-8534-7b4c1b68242d), Harbor 0.28.0, agent `invbench.agents.droid:Droid`, rig commit `c535d04c920d614e25d9d602ea744a01eccc74cf`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-07T13:55:26.153584+00:00, finished 2026-12-07T18:59:38.988612+00:00.
- Mean reward 0.5385. Agent time: median 10m 43s, total 2h 31m.
- Cost: computed from token counts at list prices (10 trials priced; $0.5974 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported n/a over 0 trials.
- CI gate: 10 trial starts held, gate closed 53m 06s of the wall time.
- Host slots: 11 trial starts waited for one of the host's 4 task slots, 1h 17m of the wall time.
- The benchmark's sources were blocked (filter-config=c125d8c0b6488e43 ca-sha256=4C:E3:F7:26:4D:99:A6:75:4D:17:9D:E0:BD:F5:4B:7F:E3:B0:72:D3:26:C5:4E:EA:85:5C:D9:8C:FF:3D:A4:7F roots=certifi-2026.11.20:bb92c6ac31c92f4f image=nginx:1.30.6-alpine). Requests to them refused: 57, in 5 trials (count-dataset-tokens, dna-insert, extract-elf, mteb-leaderboard, mteb-retrieve).
- Blocked-run settings: search: WebSearch runs through Factory's API, which needs a Factory login it does not have, so it always fails; unchanged. Names inside the container: instruction file /tmp/task.txt, key variable MODEL_API_KEY; filter CA egress-proxy.crt, public roots egress-roots.pem, trust bundle egress-bundle.pem, start script /usr/local/sbin/task-init.
- Headless settings (INVBENCH_NONINTERACTIVE=1): droid exec --skip-permissions-unsafe (as always).
- Errors: AgentTimeoutError × 3.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| count-dataset-tokens | 1.0 |  | 13 | 2m 48s | 2,009,993 (1,936,384) | 20,334 | $0.0291 |  |
| dna-insert | 0.0 |  | 2 | 10m 43s | 4,604,393 (4,505,856) | 118,802 | $0.0996 |  |
| extract-elf | 1.0 |  | 27 | 6m 50s | 6,911,006 (6,799,744) | 54,786 | $0.0700 |  |
| extract-moves-from-video | 0.0 |  | 0 | 30m 00s | n/a | n/a | n/a | AgentTimeoutError |
| filter-js-from-html | 0.0 |  | 0 | 30m 00s | n/a | n/a | n/a | AgentTimeoutError |
| headless-terminal | 1.0 |  | 0 | 6m 20s | 1,504,800 (1,490,048) | 54,569 | $0.0394 |  |
| install-windows-3.11 | 0.0 |  | 0 | 11m 23s | 4,335,798 (4,197,760) | 48,974 | $0.0627 |  |
| mteb-leaderboard | 1.0 |  | 4 | 14m 19s | 16,142,261 (16,042,112) | 87,758 | $0.1158 |  |
| mteb-retrieve | 1.0 |  | 11 | 2m 24s | 659,547 (631,552) | 15,625 | $0.0155 |  |
| raman-fitting | 0.0 |  | 0 | 8m 48s | 3,453,666 (3,431,424) | 83,426 | $0.0637 |  |
| torch-pipeline-parallelism | 0.0 |  | 0 | 15m 00s | n/a | n/a | n/a | AgentTimeoutError |
| torch-tensor-parallelism | 1.0 |  | 0 | 2m 04s | 317,476 (312,576) | 18,795 | $0.0129 |  |
| video-processing | 1.0 |  | 0 | 11m 16s | 5,157,643 (4,974,848) | 77,339 | $0.0887 |  |
