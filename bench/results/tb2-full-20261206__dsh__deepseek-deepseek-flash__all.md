# dsh · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-06 | dsh | 0.2.2rc2 | deepseek/deepseek-flash | 89 | 59/89 (66.3%) | no fetches | 10 | 108,070,194 (105,656,064) [87/89 trials] | 1,866,389 | $1.80 | 5h 54m |

- Job `tb2-full-20261206__dsh__deepseek-deepseek-flash__all` (54b19a67-7eb7-45bf-9e4d-3e84b608e6f7), Harbor 0.28.0, agent `invbench.agents.dsh:DeepSeekHarness`, rig commit `0d09884e7fe36dcd5bed014741823af8c67f527f`, host ultra, concurrency 2.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-06T16:55:41.734819+00:00, finished 2026-12-06T22:50:39.061678+00:00.
- Mean reward 0.6629. Agent time: median 2m 45s, total 8h 05m.
- Cost: computed from token counts at list prices (87 trials priced; $1.80 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported n/a over 0 trials.
- CI gate: 12 trial starts held, gate closed 1h 27m of the wall time.
- Token counts of 87 runs recounted from dsh's own logs, one usage per model response: the adapter counted each response's usage twice (the message's and its stream's last chunk), and runs killed before the end had none.
- Errors: AgentTimeoutError × 6, NonZeroAgentExitCodeError × 4.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| adaptive-rejection-sampler | 0.0 |  |  | 10m 45s | 1,688,206 (1,667,072) | 61,069 | $0.0448 |  |
| bn-fit-modify | 1.0 |  |  | 52s | 50,161 (43,904) | 7,564 | $0.0056 |  |
| break-filter-js-from-html | 1.0 |  |  | 40s | 45,486 (40,832) | 3,989 | $0.0032 |  |
| build-cython-ext | 1.0 |  |  | 2m 10s | 1,263,902 (1,212,544) | 10,683 | $0.0178 |  |
| build-pmars | 1.0 |  |  | 35s | 153,221 (135,424) | 3,432 | $0.0051 |  |
| build-pov-ray | 1.0 |  |  | 1m 08s | 619,078 (580,864) | 7,361 | $0.0119 |  |
| caffe-cifar-10 | 0.0 |  |  | 2m 09s | 49,641 (37,888) | 3,019 | $0.0037 | NonZeroAgentExitCodeError |
| cancel-async-tasks | 0.0 |  |  | 3m 45s | 17,346 (15,488) | 4,040 | $0.0027 |  |
| chess-best-move | 0.0 |  |  | 1m 35s | 34,302 (30,464) | 2,499 | $0.0022 |  |
| circuit-fibsqrt | 1.0 |  |  | 3m 10s | 717,067 (675,072) | 36,170 | $0.0300 |  |
| cobol-modernization | 1.0 |  |  | 4m 43s | 1,390,457 (1,366,016) | 41,776 | $0.0328 |  |
| code-from-image | 1.0 |  |  | 9s | 9,130 (7,296) | 761 | $0.0008 |  |
| compile-compcert | 0.0 |  |  | 5m 23s | 98,304 (87,808) | 3,844 | $0.0041 | NonZeroAgentExitCodeError |
| configure-git-webserver | 0.0 |  |  | 46s | 72,907 (66,944) | 7,114 | $0.0054 |  |
| constraints-scheduling | 1.0 |  |  | 14s | 9,317 (6,528) | 2,354 | $0.0019 |  |
| count-dataset-tokens | 1.0 |  |  | 1m 52s | 707,764 (671,616) | 10,854 | $0.0139 |  |
| crack-7z-hash | 1.0 |  |  | 12m 54s | 1,458,820 (1,417,216) | 25,021 | $0.0255 |  |
| custom-memory-heap-crash | 1.0 |  |  | 5m 42s | 151,878 (136,064) | 5,007 | $0.0058 |  |
| db-wal-recovery | 0.0 |  |  | 15m 00s | 1,062,078 (1,032,704) | 21,680 | $0.0205 | AgentTimeoutError |
| distribution-search | 1.0 |  |  | 57s | 72,740 (69,504) | 10,143 | $0.0068 |  |
| dna-assembly | 0.0 |  |  | 4m 27s | 1,081,402 (1,058,304) | 49,382 | $0.0363 |  |
| dna-insert | 0.0 |  |  | 7m 07s | 745,919 (719,360) | 19,802 | $0.0180 |  |
| extract-elf | 0.0 |  |  | 1m 57s | 340,573 (314,496) | 20,522 | $0.0172 |  |
| extract-moves-from-video | 0.0 |  |  | 30m 00s | 1,535,569 (1,474,176) | 16,326 | $0.0234 | AgentTimeoutError |
| feal-differential-cryptanalysis | 1.0 |  |  | 2m 47s | 303,240 (287,104) | 26,140 | $0.0190 |  |
| feal-linear-cryptanalysis | 1.0 |  |  | 49s | 69,357 (64,000) | 8,685 | $0.0062 |  |
| filter-js-from-html | 0.0 |  |  | 15m 55s | 4,048,978 (4,013,568) | 102,111 | $0.0786 |  |
| financial-document-processor | 1.0 |  |  | 47s | 399,280 (352,384) | 7,066 | $0.0123 |  |
| fix-code-vulnerability | 1.0 |  |  | 17s | 69,360 (53,888) | 1,891 | $0.0036 |  |
| fix-git | 1.0 |  |  | 12s | 21,487 (16,512) | 1,316 | $0.0016 |  |
| fix-ocaml-gc | 1.0 |  |  | 6m 55s | 1,707,463 (1,637,120) | 10,079 | $0.0215 |  |
| gcode-to-text | 0.0 |  |  | 2m 48s | 1,607,854 (1,572,736) | 29,180 | $0.0275 |  |
| git-leak-recovery | 1.0 |  |  | 12s | 13,374 (10,752) | 2,030 | $0.0016 |  |
| git-multibranch | 1.0 |  |  | 6m 17s | 146,625 (134,656) | 9,126 | $0.0077 |  |
| gpt2-codegolf | 0.0 |  |  | 15m 00s | 2,903,053 (2,857,856) | 44,037 | $0.0418 | AgentTimeoutError |
| headless-terminal | 1.0 |  |  | 47s | 35,123 (29,824) | 8,472 | $0.0060 |  |
| hf-model-inference | 0.0 |  |  | 26s | 11,372 (9,088) | 1,772 | $0.0014 |  |
| install-windows-3.11 | 0.0 |  |  | 16m 37s | 5,072,932 (5,010,944) | 42,629 | $0.0499 |  |
| kv-store-grpc | 0.0 |  |  | 14s | 8,497 (6,784) | 1,496 | $0.0012 |  |
| large-scale-text-editing | 1.0 |  |  | 13m 38s | 448,438 (439,680) | 23,036 | $0.0165 |  |
| largest-eigenval | 0.0 |  |  | 15m 00s | 8,854,998 (8,799,232) | 116,885 | $0.1049 | AgentTimeoutError |
| llm-inference-batching-scheduler | 1.0 |  |  | 5m 24s | 568,775 (545,408) | 27,278 | $0.0215 |  |
| log-summary-date-ranges | 1.0 |  |  | 9s | 13,268 (9,728) | 1,200 | $0.0013 |  |
| mailman | 1.0 |  |  | 4m 18s | 1,853,541 (1,789,824) | 16,170 | $0.0246 |  |
| make-doom-for-mips | 0.0 |  |  | 10m 20s | 14,394,322 (14,223,872) | 89,200 | $0.1218 |  |
| make-mips-interpreter | 0.0 |  |  | 13m 32s | 11,432,300 (11,295,232) | 70,777 | $0.0969 |  |
| mcmc-sampling-stan | 1.0 |  |  | 7m 47s | 379,657 (360,832) | 9,437 | $0.0096 |  |
| merge-diff-arc-agi-task | 1.0 |  |  | 5m 43s | 117,196 (110,080) | 6,976 | $0.0056 |  |
| model-extraction-relu-logits | 1.0 |  |  | 2m 59s | 205,989 (197,760) | 35,303 | $0.0230 |  |
| modernize-scientific-stack | 1.0 |  |  | 11s | 7,381 (5,120) | 1,663 | $0.0014 |  |
| mteb-leaderboard | 1.0 |  |  | 15m 46s | 6,293,889 (6,187,264) | 28,674 | $0.0518 |  |
| mteb-retrieve | 1.0 |  |  | 2m 00s | 215,826 (198,272) | 8,511 | $0.0083 |  |
| multi-source-data-merger | 1.0 |  |  | 25s | 21,662 (19,072) | 4,822 | $0.0033 |  |
| nginx-request-logging | 1.0 |  |  | 19s | 28,750 (22,784) | 2,887 | $0.0027 |  |
| openssl-selfsigned-cert | 1.0 |  |  | 23s | 27,054 (24,704) | 3,943 | $0.0028 |  |
| overfull-hbox | 1.0 |  |  | 5m 03s | 80,032 (69,120) | 6,127 | $0.0055 |  |
| password-recovery | 1.0 |  |  | 53s | 212,656 (195,200) | 9,690 | $0.0090 |  |
| path-tracing | 1.0 |  |  | 1m 30s | 834,550 (778,368) | 16,511 | $0.0207 |  |
| path-tracing-reverse | 1.0 |  |  | 3m 04s | 1,426,466 (1,353,472) | 40,540 | $0.0393 |  |
| polyglot-c-py | 0.0 |  |  | 6m 10s | 102,432 (99,584) | 13,057 | $0.0086 |  |
| polyglot-rust-c | 0.0 |  |  | 1m 22s | 85,977 (84,096) | 16,846 | $0.0106 |  |
| portfolio-optimization | 1.0 |  |  | 2m 05s | 60,308 (55,168) | 8,108 | $0.0058 |  |
| protein-assembly | 0.0 |  |  | 12m 07s | 2,750,613 (2,688,896) | 46,564 | $0.0453 |  |
| prove-plus-comm | 1.0 |  |  | 9s | 7,266 (6,016) | 989 | $0.0008 |  |
| pypi-server | 0.0 |  |  | 26s | 70,456 (61,568) | 2,793 | $0.0032 |  |
| pytorch-model-cli | 0.0 |  |  | 2m 45s | 619,316 (600,064) | 20,852 | $0.0172 |  |
| pytorch-model-recovery | 1.0 |  |  | 1m 28s | 229,955 (217,856) | 14,677 | $0.0113 |  |
| qemu-alpine-ssh | n/a |  |  | n/a | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| qemu-startup | n/a |  |  | n/a | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| query-optimize | 1.0 |  |  | 3m 24s | 310,343 (291,456) | 16,071 | $0.0134 |  |
| raman-fitting | 0.0 |  |  | 15m 00s | 1,906,925 (1,855,104) | 62,477 | $0.0508 | AgentTimeoutError |
| regex-chess | 1.0 |  |  | 12m 54s | 3,296,834 (3,236,608) | 81,491 | $0.0676 |  |
| regex-log | 1.0 |  |  | 1m 38s | 379,339 (372,352) | 21,187 | $0.0149 |  |
| reshard-c4-data | 1.0 |  |  | 2m 00s | 253,994 (247,936) | 24,210 | $0.0162 |  |
| rstan-to-pystan | 1.0 |  |  | 4m 59s | 747,252 (708,480) | 11,613 | $0.0149 |  |
| sam-cell-seg | 0.0 |  |  | 13m 18s | 3,164,659 (3,117,568) | 65,933 | $0.0560 |  |
| sanitize-git-repo | 1.0 |  |  | 1m 26s | 702,463 (652,416) | 10,127 | $0.0155 |  |
| schemelike-metacircular-eval | 1.0 |  |  | 4m 18s | 845,926 (815,232) | 24,467 | $0.0217 |  |
| sparql-university | 1.0 |  |  | 50s | 76,499 (67,584) | 10,101 | $0.0076 |  |
| sqlite-db-truncate | 1.0 |  |  | 30s | 86,003 (73,984) | 5,763 | $0.0055 |  |
| sqlite-with-gcov | 1.0 |  |  | 1m 19s | 100,546 (85,504) | 2,615 | $0.0041 |  |
| torch-pipeline-parallelism | 1.0 |  |  | 2m 49s | 337,576 (314,496) | 35,619 | $0.0258 |  |
| torch-tensor-parallelism | 1.0 |  |  | 1m 00s | 35,645 (32,384) | 12,048 | $0.0078 |  |
| train-fasttext | 0.0 |  |  | 1h 00m | 1,176,844 (1,142,528) | 24,086 | $0.0230 | AgentTimeoutError |
| tune-mjcf | 1.0 |  |  | 11m 27s | 235,567 (221,440) | 10,249 | $0.0089 |  |
| video-processing | 1.0 |  |  | 8m 35s | 12,426,683 (12,238,976) | 81,295 | $0.1137 |  |
| vulnerable-secret | 1.0 |  |  | 12s | 36,820 (28,800) | 1,214 | $0.0020 |  |
| winning-avg-corewars | 1.0 |  |  | 14m 24s | 540,755 (522,624) | 19,793 | $0.0162 |  |
| write-compressor | 1.0 |  |  | 2m 41s | 273,185 (267,520) | 32,072 | $0.0209 |  |
