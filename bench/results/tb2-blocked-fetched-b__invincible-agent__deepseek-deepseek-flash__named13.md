# invincible-agent · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-07 | invincible-agent | 0.1.0 (git 8262d1a2914b) | deepseek/deepseek-flash | 13 | 9/13 (69.2%) | 8 / 8 | 0 | 72,784,584 (72,148,224) | 844,826 | $0.8188 | 4h 46m |

- Job `tb2-blocked-fetched-b__invincible-agent__deepseek-deepseek-flash__named13` (1b647b10-e8e4-4662-a569-c4d63886fce1), Harbor 0.28.0, agent `invbench.agents.invincible:InvincibleAgent`, rig commit `c535d04c920d614e25d9d602ea744a01eccc74cf`, host ultra, concurrency 1.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-07T13:55:26.695919+00:00, finished 2026-12-07T18:41:34.172105+00:00.
- Mean reward 0.6923. Agent time: median 6m 31s, total 2h 17m.
- Cost: computed from token counts at list prices (13 trials priced; $0.8188 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported $0.8188 over 13 trials.
- CI gate: 6 trial starts held, gate closed 33m 04s of the wall time.
- Host slots: 11 trial starts waited for one of the host's 4 task slots, 1h 43m of the wall time.
- The benchmark's sources were blocked (filter-config=c125d8c0b6488e43 ca-sha256=4C:E3:F7:26:4D:99:A6:75:4D:17:9D:E0:BD:F5:4B:7F:E3:B0:72:D3:26:C5:4E:EA:85:5C:D9:8C:FF:3D:A4:7F roots=certifi-2026.11.20:bb92c6ac31c92f4f image=nginx:1.30.6-alpine). Requests to them refused: 36, in 6 trials (count-dataset-tokens, extract-elf, headless-terminal, mteb-leaderboard, mteb-retrieve, torch-pipeline-parallelism).
- Blocked-run settings: search: no search tool; all its web access leaves from the container, through the filter. Names inside the container: instruction file /tmp/task.txt, key variable MODEL_API_KEY; filter CA egress-proxy.crt, public roots egress-roots.pem, trust bundle egress-bundle.pem, start script /usr/local/sbin/task-init.
- Headless settings (INVBENCH_NONINTERACTIVE=1): -p headless mode allows every action, --allow-outside (as always).
- Harness install: what it downloads from GitHub came from the rig's install cache (lock=19ea08d970bdc19d dir=/srv/invincible-bench/cache/install; bench/install-cache.json).
- Contamination: 1 passed trials fetched the benchmark's own sources (extract-elf (A)); counted as failures that is 8 passed (8 counting grade A only). Grades: A tests, solutions, listings, clones; B task documents (invbench.contamination).

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| count-dataset-tokens | 1.0 |  | 1 | 3m 22s | 788,214 (763,904) | 21,085 | $0.0186 |  |
| dna-insert | 1.0 |  | 0 | 5m 52s | 858,922 (843,904) | 69,920 | $0.0467 |  |
| extract-elf | 1.0 | A | 6 | 1m 32s | 691,559 (659,456) | 13,145 | $0.0147 |  |
| extract-moves-from-video | 1.0 |  | 0 | 24m 43s | 15,140,999 (15,024,256) | 99,746 | $0.1224 |  |
| filter-js-from-html | 0.0 |  | 0 | 12m 29s | 6,584,109 (6,555,648) | 125,408 | $0.0992 |  |
| headless-terminal | 1.0 |  | 1 | 6m 31s | 1,589,869 (1,567,872) | 37,971 | $0.0308 |  |
| install-windows-3.11 | 0.0 |  | 0 | 27m 25s | 11,569,263 (11,478,400) | 109,438 | $0.1137 |  |
| mteb-leaderboard | 1.0 |  | 4 | 15m 03s | 16,480,857 (16,353,152) | 82,931 | $0.1180 |  |
| mteb-retrieve | 1.0 |  | 17 | 3m 06s | 1,010,928 (980,608) | 12,146 | $0.0148 |  |
| raman-fitting | 0.0 |  | 0 | 6m 49s | 1,425,031 (1,407,104) | 78,592 | $0.0541 |  |
| torch-pipeline-parallelism | 0.0 |  | 7 | 6m 25s | 1,408,770 (1,392,512) | 49,340 | $0.0362 |  |
| torch-tensor-parallelism | 1.0 |  | 0 | 4m 39s | 700,097 (686,976) | 32,995 | $0.0238 |  |
| video-processing | 1.0 |  | 0 | 19m 13s | 14,535,966 (14,434,432) | 112,109 | $0.1258 |  |
