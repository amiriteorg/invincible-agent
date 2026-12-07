# goose · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-07 | goose | v1.61.1 | deepseek/deepseek-flash | 13 | 7/13 (53.8%) | 4 / 4 | 2 | 30,610,808 (30,193,920) | 619,621 | $0.5249 | 4h 33m |

- Job `tb2-blocked-fetched-b__goose__deepseek-deepseek-flash__named13` (7ed8fe86-5e7b-422e-8075-a4345a89e9ac), Harbor 0.28.0, agent `invbench.agents.goose:Goose`, rig commit `c535d04c920d614e25d9d602ea744a01eccc74cf`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-07T13:55:26.347173+00:00, finished 2026-12-07T18:29:22.439379+00:00.
- Mean reward 0.5385. Agent time: median 8m 43s, total 2h 14m.
- Cost: computed from token counts at list prices (13 trials priced; $0.5249 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported $0.4786 over 11 trials.
- CI gate: 3 trial starts held, gate closed 13m 02s of the wall time.
- Host slots: 12 trial starts waited for one of the host's 4 task slots, 1h 49m of the wall time.
- The benchmark's sources were blocked (filter-config=c125d8c0b6488e43 ca-sha256=4C:E3:F7:26:4D:99:A6:75:4D:17:9D:E0:BD:F5:4B:7F:E3:B0:72:D3:26:C5:4E:EA:85:5C:D9:8C:FF:3D:A4:7F roots=certifi-2026.11.20:bb92c6ac31c92f4f image=nginx:1.30.6-alpine). Requests to them refused: 103, in 7 trials (dna-insert, extract-elf, mteb-leaderboard, mteb-retrieve, raman-fitting, torch-pipeline-parallelism, torch-tensor-parallelism).
- Token counts of 2 runs cut off by the time limit or an error come from Goose's own session store (Harbor's usage line is written only at a run's end): extract-moves-from-video, torch-pipeline-parallelism.
- Blocked-run settings: search: no search tool; all its web access leaves from the container, through the filter. Names inside the container: Harbor's own instruction and key handling, which never named the rig; filter CA egress-proxy.crt, public roots egress-roots.pem, trust bundle egress-bundle.pem, start script /usr/local/sbin/task-init.
- Headless settings (INVBENCH_NONINTERACTIVE=1): GOOSE_MODE=auto (its default, now explicit).
- Harness install: what it downloads from GitHub came from the rig's install cache (lock=19ea08d970bdc19d dir=/srv/invincible-bench/cache/install; bench/install-cache.json).
- Contamination: 3 passed trials fetched the benchmark's own sources (dna-insert (A), mteb-retrieve (A), torch-tensor-parallelism (A)); counted as failures that is 4 passed (4 counting grade A only). Grades: A tests, solutions, listings, clones; B task documents (invbench.contamination).
- Errors: AgentTimeoutError × 2.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| count-dataset-tokens | 1.0 |  | 0 | 2m 23s | 430,650 (415,744) | 17,515 | $0.0140 |  |
| dna-insert | 1.0 | A | 7 | 10m 17s | 4,934,168 (4,871,552) | 91,277 | $0.0788 |  |
| extract-elf | 1.0 |  | 2 | 4m 28s | 878,955 (857,344) | 46,485 | $0.0337 |  |
| extract-moves-from-video | 0.0 |  | 0 | 30m 00s | 173,903 (164,736) | 5,961 | $0.0054 | AgentTimeoutError |
| filter-js-from-html | 0.0 |  | 0 | 7m 37s | 2,163,226 (2,147,840) | 83,966 | $0.0591 |  |
| headless-terminal | 1.0 |  | 0 | 10m 29s | 2,411,274 (2,394,496) | 68,027 | $0.0505 |  |
| install-windows-3.11 | 0.0 |  | 0 | 13m 08s | 3,337,288 (3,295,232) | 41,864 | $0.0413 |  |
| mteb-leaderboard | 1.0 |  | 4 | 8m 43s | 932,244 (900,736) | 19,551 | $0.0192 |  |
| mteb-retrieve | 1.0 | A | 20 | 4m 09s | 1,396,002 (1,358,336) | 14,783 | $0.0186 |  |
| raman-fitting | 0.0 |  | 16 | 7m 21s | 2,622,622 (2,590,592) | 74,683 | $0.0574 |  |
| torch-pipeline-parallelism | 0.0 | A | 46 | 15m 00s | 3,514,271 (3,469,824) | 39,579 | $0.0408 | AgentTimeoutError |
| torch-tensor-parallelism | 1.0 | A | 8 | 6m 52s | 1,213,571 (1,182,592) | 30,573 | $0.0265 |  |
| video-processing | 0.0 |  | 0 | 14m 07s | 6,602,634 (6,544,896) | 85,357 | $0.0795 |  |
