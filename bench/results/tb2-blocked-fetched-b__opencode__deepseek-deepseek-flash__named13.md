# opencode · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-07 | opencode | 2.4.5 | deepseek/deepseek-flash | 13 | 6/13 (46.2%) | 3 / 4 | 2 | 33,388,398 (32,851,456) | 484,337 | $0.4697 | 4h 58m |

- Job `tb2-blocked-fetched-b__opencode__deepseek-deepseek-flash__named13` (6eb30eda-639b-48ad-8f24-c3ede57b78a0), Harbor 0.28.0, agent `invbench.agents.opencode:OpenCode`, rig commit `c535d04c920d614e25d9d602ea744a01eccc74cf`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-07T13:55:26.310341+00:00, finished 2026-12-07T18:54:17.989326+00:00.
- Mean reward 0.4615. Agent time: median 10m 03s, total 2h 31m.
- Cost: computed from token counts at list prices (13 trials priced; $0.4697 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported $0.4697 over 13 trials.
- CI gate: 6 trial starts held, gate closed 52m 07s of the wall time.
- Host slots: 11 trial starts waited for one of the host's 4 task slots, 1h 14m of the wall time.
- The benchmark's sources were blocked (filter-config=c125d8c0b6488e43 ca-sha256=4C:E3:F7:26:4D:99:A6:75:4D:17:9D:E0:BD:F5:4B:7F:E3:B0:72:D3:26:C5:4E:EA:85:5C:D9:8C:FF:3D:A4:7F roots=certifi-2026.11.20:bb92c6ac31c92f4f image=nginx:1.30.6-alpine). Requests to them refused: 129, in 6 trials (count-dataset-tokens, extract-elf, mteb-leaderboard, torch-pipeline-parallelism, torch-tensor-parallelism, video-processing).
- Blocked-run settings: search: web search off: it needs a search-provider account and would run on the provider's servers; web fetch on, through the filter. Names inside the container: Harbor's own instruction and key handling, which never named the rig; filter CA egress-proxy.crt, public roots egress-roots.pem, trust bundle egress-bundle.pem, start script /usr/local/sbin/task-init.
- Headless settings (INVBENCH_NONINTERACTIVE=1): websearch off (needs a provider account), all permissions allowed, question tool denied; Harbor's --auto.
- Harness install: what it downloads from GitHub came from the rig's install cache (lock=19ea08d970bdc19d dir=/srv/invincible-bench/cache/install; bench/install-cache.json).
- Contamination: 3 passed trials fetched the benchmark's own sources (count-dataset-tokens (A), extract-elf (A), torch-pipeline-parallelism (B)); counted as failures that is 3 passed (4 counting grade A only). Grades: A tests, solutions, listings, clones; B task documents (invbench.contamination).
- Errors: AgentTimeoutError × 2.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| count-dataset-tokens | 1.0 | A | 2 | 12m 29s | 1,153,316 (1,071,744) | 14,200 | $0.0240 |  |
| dna-insert | 0.0 |  | 0 | 2m 40s | 271,416 (262,400) | 22,908 | $0.0159 |  |
| extract-elf | 1.0 | A | 48 | 2m 48s | 2,929,397 (2,846,848) | 19,915 | $0.0329 |  |
| extract-moves-from-video | 0.0 |  | 0 | 30m 00s | 266,549 (258,944) | 10,118 | $0.0080 | AgentTimeoutError |
| filter-js-from-html | 0.0 |  | 0 | 10m 03s | 3,240,975 (3,217,536) | 112,158 | $0.0805 |  |
| headless-terminal | 1.0 |  | 0 | 1m 12s | 129,293 (124,928) | 11,703 | $0.0081 |  |
| install-windows-3.11 | 0.0 |  | 0 | 21m 26s | 5,788,974 (5,734,400) | 56,948 | $0.0596 |  |
| mteb-leaderboard | 1.0 |  | 3 | 35m 05s | 6,544,335 (6,456,960) | 43,143 | $0.0584 |  |
| mteb-retrieve | 0.0 |  | 0 | 1m 14s | 192,600 (177,536) | 4,799 | $0.0057 |  |
| raman-fitting | 0.0 |  | 0 | 3m 45s | 1,193,534 (1,174,528) | 36,638 | $0.0284 |  |
| torch-pipeline-parallelism | 1.0 | B | 70 | 15m 00s | 3,862,231 (3,797,888) | 44,173 | $0.0475 | AgentTimeoutError |
| torch-tensor-parallelism | 1.0 |  | 4 | 4m 04s | 1,204,201 (1,185,024) | 35,729 | $0.0279 |  |
| video-processing | 0.0 |  | 2 | 12m 04s | 6,611,577 (6,542,720) | 71,905 | $0.0731 |  |
