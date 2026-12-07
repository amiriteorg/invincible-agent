# oracle · no model · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-07 | oracle | 1.0.0 | none | 13 | 12/13 (92.3%) | no fetches | 0 | n/a | n/a | n/a | 3h 03m |

- Job `tb2-blocked-fetched-b__oracle__deepseek-deepseek-flash__named13` (6736a694-dcc2-431b-83ab-d677a16d16a9), Harbor 0.28.0, agent `oracle`, rig commit `c535d04c920d614e25d9d602ea744a01eccc74cf`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-07T13:55:24.333917+00:00, finished 2026-12-07T16:59:02.707241+00:00.
- Mean reward 0.9231. Agent time: median 1s, total 6m 33s.
- Cost: computed from token counts at list prices (0 trials priced; n/a if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported n/a over 0 trials.
- CI gate: 3 trial starts held, gate closed 36m 05s of the wall time.
- Host slots: 10 trial starts waited for one of the host's 4 task slots, 2h 10m of the wall time.
- The benchmark's sources were blocked (filter-config=c125d8c0b6488e43 ca-sha256=4C:E3:F7:26:4D:99:A6:75:4D:17:9D:E0:BD:F5:4B:7F:E3:B0:72:D3:26:C5:4E:EA:85:5C:D9:8C:FF:3D:A4:7F roots=certifi-2026.11.20:bb92c6ac31c92f4f image=nginx:1.30.6-alpine). Requests to them refused: 0, in 0 trials.
- Blocked-run settings: search: no agent. Names inside the container: Harbor's own instruction and key handling, which never named the rig; filter CA egress-proxy.crt, public roots egress-roots.pem, trust bundle egress-bundle.pem, start script /usr/local/sbin/task-init.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| count-dataset-tokens | 1.0 |  | 0 | 19s | n/a | n/a | n/a |  |
| dna-insert | 1.0 |  | 0 | 7s | n/a | n/a | n/a |  |
| extract-elf | 1.0 |  | 0 | 1s | n/a | n/a | n/a |  |
| extract-moves-from-video | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| filter-js-from-html | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| headless-terminal | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| install-windows-3.11 | 0.0 |  | 0 | 4m 19s | n/a | n/a | n/a |  |
| mteb-leaderboard | 1.0 |  | 0 | 1m 31s | n/a | n/a | n/a |  |
| mteb-retrieve | 1.0 |  | 0 | 10s | n/a | n/a | n/a |  |
| raman-fitting | 1.0 |  | 0 | 5s | n/a | n/a | n/a |  |
| torch-pipeline-parallelism | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| torch-tensor-parallelism | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| video-processing | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
