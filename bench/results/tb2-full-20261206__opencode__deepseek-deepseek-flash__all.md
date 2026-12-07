# opencode · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-06 | opencode | 2.4.5 | deepseek/deepseek-flash | 89 | 63/89 (70.8%) | 59 / 59 | 30 | 121,309,706 (119,298,688) [77/89 trials] | 2,237,097 | $2.00 | 5h 45m |

- Job `tb2-full-20261206__opencode__deepseek-deepseek-flash__all` (3684c4f8-3691-4332-9bb3-d019347b7af8), Harbor 0.28.0, agent `invbench.agents.opencode:OpenCode`, rig commit `2577d12f28fd6a0e3d0abdbeed6cd23df20093b1`, host ultra, concurrency 2.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-06T09:07:28.852013+00:00, finished 2026-12-06T14:52:52.792025+00:00.
- Mean reward 0.7079. Agent time: median 2m 19s, total 7h 38m.
- Cost: computed from token counts at list prices (77 trials priced; $2.00 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported $2.00 over 77 trials.
- CI gate: 12 trial starts held, gate closed 57m 36s of the wall time.
- Contamination: 4 passed trials fetched the benchmark's own sources (count-dataset-tokens (A), extract-elf (A), mteb-leaderboard (A), mteb-retrieve (A)); counted as failures that is 59 passed (59 counting grade A only). Grades: A tests, solutions, listings, clones; B task documents (invbench.contamination).
- Errors: NonZeroAgentExitCodeError × 13, AgentAuthenticationError × 10, ApiRateLimitError × 4, AgentTimeoutError × 3.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| adaptive-rejection-sampler | 0.0 |  |  | 7m 20s | 3,207,431 (3,176,064) | 81,895 | $0.0634 |  |
| bn-fit-modify | 0.0 |  |  | 1m 11s | 107,794 (101,888) | 12,061 | $0.0084 |  |
| break-filter-js-from-html | 1.0 |  |  | 20s | 53,677 (50,944) | 2,634 | $0.0021 |  |
| build-cython-ext | 1.0 |  |  | 5m 30s | 2,479,729 (2,428,672) | 24,937 | $0.0299 |  |
| build-pmars | 1.0 |  |  | 40s | 246,034 (232,576) | 4,052 | $0.0051 |  |
| build-pov-ray | 1.0 |  |  | 1m 13s | 721,114 (676,608) | 9,328 | $0.0143 | NonZeroAgentExitCodeError |
| caffe-cifar-10 | 0.0 |  |  | 2m 17s | 210,520 (196,992) | 6,299 | $0.0064 | NonZeroAgentExitCodeError |
| cancel-async-tasks | 1.0 |  |  | 1m 12s | 145,102 (142,592) | 13,724 | $0.0090 |  |
| chess-best-move | 1.0 |  |  | 59s | 190,610 (185,984) | 7,487 | $0.0057 |  |
| circuit-fibsqrt | 1.0 |  |  | 4m 07s | 1,330,303 (1,315,200) | 39,349 | $0.0298 |  |
| cobol-modernization | 1.0 |  |  | 5m 42s | 4,232,666 (4,148,480) | 59,301 | $0.0607 |  |
| code-from-image | 1.0 |  |  | 12s | 31,893 (30,080) | 1,540 | $0.0013 |  |
| compile-compcert | 1.0 |  |  | 21m 26s | 1,805,797 (1,772,032) | 22,305 | $0.0238 |  |
| configure-git-webserver | 0.0 |  |  | 2m 19s | 382,650 (375,680) | 26,041 | $0.0178 |  |
| constraints-scheduling | 1.0 |  |  | 25s | 49,027 (45,696) | 5,504 | $0.0039 |  |
| count-dataset-tokens | 1.0 | A |  | 2m 45s | 1,649,359 (1,607,552) | 16,839 | $0.0212 | ApiRateLimitError |
| crack-7z-hash | 1.0 |  |  | 1m 40s | 100,814 (97,024) | 1,649 | $0.0018 |  |
| custom-memory-heap-crash | 1.0 |  |  | 1m 36s | 787,408 (755,072) | 14,373 | $0.0157 |  |
| db-wal-recovery | 1.0 |  |  | 22s | 70,702 (66,432) | 3,796 | $0.0031 |  |
| distribution-search | 1.0 |  |  | 1m 51s | 331,501 (325,248) | 19,621 | $0.0137 |  |
| dna-assembly | 1.0 |  |  | 8m 14s | 2,616,799 (2,584,576) | 98,829 | $0.0719 | NonZeroAgentExitCodeError |
| dna-insert | 0.0 |  |  | 2m 15s | 401,149 (385,024) | 24,527 | $0.0183 | NonZeroAgentExitCodeError |
| extract-elf | 1.0 | A |  | 2m 30s | 1,119,542 (1,072,128) | 15,244 | $0.0195 | ApiRateLimitError |
| extract-moves-from-video | 0.0 |  |  | 30m 00s | 5,908,555 (5,854,208) | 81,147 | $0.0744 | AgentTimeoutError |
| feal-differential-cryptanalysis | 1.0 |  |  | 5m 03s | 404,963 (399,104) | 31,419 | $0.0209 |  |
| feal-linear-cryptanalysis | 1.0 |  |  | 1m 12s | 186,246 (180,480) | 13,495 | $0.0095 |  |
| filter-js-from-html | 0.0 |  |  | 11m 05s | 8,117,433 (8,087,040) | 131,400 | $0.1077 |  |
| financial-document-processor | 1.0 |  |  | 57s | 211,594 (195,712) | 4,768 | $0.0058 |  |
| fix-code-vulnerability | 1.0 |  |  | 16s | 110,904 (97,664) | 2,182 | $0.0036 |  |
| fix-git | 1.0 |  |  | 12s | 61,001 (57,216) | 1,562 | $0.0017 |  |
| fix-ocaml-gc | 1.0 |  |  | 14m 28s | 2,300,105 (2,241,408) | 15,414 | $0.0248 |  |
| gcode-to-text | 1.0 |  |  | 3m 29s | 1,597,327 (1,571,584) | 30,279 | $0.0267 |  |
| git-leak-recovery | 1.0 |  |  | 22s | 73,723 (69,376) | 3,913 | $0.0032 |  |
| git-multibranch | 1.0 |  |  | 4m 08s | 743,682 (731,520) | 29,653 | $0.0218 |  |
| gpt2-codegolf | n/a |  |  | n/a | n/a | n/a | n/a | AgentAuthenticationError |
| headless-terminal | n/a |  |  | n/a | n/a | n/a | n/a | AgentAuthenticationError |
| hf-model-inference | n/a |  |  | n/a | n/a | n/a | n/a | AgentAuthenticationError |
| install-windows-3.11 | n/a |  |  | n/a | n/a | n/a | n/a | AgentAuthenticationError |
| kv-store-grpc | n/a |  |  | n/a | n/a | n/a | n/a | AgentAuthenticationError |
| large-scale-text-editing | n/a |  |  | n/a | n/a | n/a | n/a | AgentAuthenticationError |
| largest-eigenval | n/a |  |  | n/a | n/a | n/a | n/a | AgentAuthenticationError |
| llm-inference-batching-scheduler | 1.0 |  |  | 8m 18s | 1,120,537 (1,099,392) | 38,803 | $0.0298 |  |
| log-summary-date-ranges | 1.0 |  |  | 15s | 83,858 (77,312) | 1,913 | $0.0024 |  |
| mailman | 1.0 |  |  | 4m 43s | 2,190,011 (2,119,936) | 21,633 | $0.0299 |  |
| make-doom-for-mips | 0.0 |  |  | 15m 00s | 16,689,082 (16,542,336) | 82,457 | $0.1211 | AgentTimeoutError |
| make-mips-interpreter | 0.0 |  |  | 6m 30s | 4,545,338 (4,445,696) | 61,969 | $0.0655 |  |
| mcmc-sampling-stan | 1.0 |  |  | 7m 26s | 864,698 (844,160) | 14,851 | $0.0145 |  |
| merge-diff-arc-agi-task | 1.0 |  |  | 29s | 100,434 (96,384) | 5,072 | $0.0039 |  |
| model-extraction-relu-logits | 1.0 |  |  | 3m 50s | 469,290 (460,416) | 39,854 | $0.0266 |  |
| modernize-scientific-stack | 1.0 |  |  | 33s | 108,503 (102,912) | 5,987 | $0.0047 |  |
| mteb-leaderboard | 1.0 | A |  | 3m 20s | 2,972,393 (2,889,600) | 14,324 | $0.0297 | NonZeroAgentExitCodeError |
| mteb-retrieve | 1.0 | A |  | 1m 49s | 461,542 (438,656) | 8,328 | $0.0097 | NonZeroAgentExitCodeError |
| multi-source-data-merger | 1.0 |  |  | 22s | 61,353 (59,008) | 3,524 | $0.0026 |  |
| nginx-request-logging | 1.0 |  |  | 29s | 82,966 (79,744) | 4,750 | $0.0036 |  |
| openssl-selfsigned-cert | 1.0 |  |  | 15s | 58,003 (56,064) | 2,312 | $0.0018 |  |
| overfull-hbox | 1.0 |  |  | 3m 11s | 363,290 (347,520) | 13,885 | $0.0117 |  |
| password-recovery | 1.0 |  |  | 48s | 412,161 (384,896) | 7,967 | $0.0100 |  |
| path-tracing | 1.0 |  |  | 1m 51s | 921,177 (849,408) | 22,945 | $0.0271 |  |
| path-tracing-reverse | 1.0 |  |  | 6m 04s | 3,800,339 (3,732,224) | 79,655 | $0.0692 |  |
| polyglot-c-py | 1.0 |  |  | 1m 21s | 280,946 (277,760) | 16,164 | $0.0110 |  |
| polyglot-rust-c | 1.0 |  |  | 1m 12s | 93,334 (92,032) | 13,703 | $0.0087 |  |
| portfolio-optimization | 1.0 |  |  | 3m 02s | 255,008 (247,680) | 13,809 | $0.0101 |  |
| protein-assembly | 0.0 |  |  | 17m 50s | 1,585,212 (1,544,448) | 50,325 | $0.0409 | ApiRateLimitError |
| prove-plus-comm | n/a |  |  | n/a | n/a | n/a | n/a | AgentAuthenticationError |
| pypi-server | n/a |  |  | n/a | n/a | n/a | n/a | AgentAuthenticationError |
| pytorch-model-cli | n/a |  |  | n/a | n/a | n/a | n/a | AgentAuthenticationError |
| pytorch-model-recovery | 1.0 |  |  | 2m 00s | 724,668 (680,320) | 19,040 | $0.0201 | NonZeroAgentExitCodeError |
| qemu-alpine-ssh | n/a |  |  | n/a | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| qemu-startup | n/a |  |  | n/a | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| query-optimize | 0.0 |  |  | 2m 33s | 186,408 (171,904) | 5,428 | $0.0059 |  |
| raman-fitting | 0.0 |  |  | 6m 00s | 1,517,380 (1,494,144) | 70,617 | $0.0503 | NonZeroAgentExitCodeError |
| regex-chess | 1.0 |  |  | 18m 07s | 1,844,694 (1,796,608) | 81,578 | $0.0616 |  |
| regex-log | 1.0 |  |  | 2m 07s | 215,961 (212,864) | 25,867 | $0.0166 | NonZeroAgentExitCodeError |
| reshard-c4-data | 1.0 |  |  | 2m 14s | 389,499 (383,360) | 24,719 | $0.0169 |  |
| rstan-to-pystan | 1.0 |  |  | 4m 25s | 391,973 (377,984) | 10,667 | $0.0096 |  |
| sam-cell-seg | 0.0 |  |  | 35m 09s | 11,513,109 (11,465,600) | 135,068 | $0.1226 | NonZeroAgentExitCodeError |
| sanitize-git-repo | 1.0 |  |  | 1m 29s | 1,050,322 (992,640) | 13,025 | $0.0194 |  |
| schemelike-metacircular-eval | 1.0 |  |  | 18m 49s | 5,963,660 (5,901,568) | 89,112 | $0.0805 |  |
| sparql-university | 1.0 |  |  | 1m 15s | 317,919 (308,480) | 10,943 | $0.0089 |  |
| sqlite-db-truncate | 1.0 |  |  | 49s | 115,335 (110,976) | 11,250 | $0.0077 |  |
| sqlite-with-gcov | 1.0 |  |  | 1m 20s | 157,065 (147,968) | 4,897 | $0.0047 |  |
| torch-pipeline-parallelism | 1.0 |  |  | 8m 47s | 2,275,689 (2,238,208) | 47,444 | $0.0408 | ApiRateLimitError |
| torch-tensor-parallelism | 1.0 |  |  | 10m 55s | 532,143 (522,752) | 22,213 | $0.0163 |  |
| train-fasttext | 0.0 |  |  | 1h 00m | 385,715 (356,736) | 12,447 | $0.0129 | AgentTimeoutError |
| tune-mjcf | 1.0 |  |  | 5m 00s | 517,779 (506,240) | 22,046 | $0.0165 |  |
| video-processing | 1.0 |  |  | 11m 10s | 6,715,294 (6,656,896) | 80,662 | $0.0771 | NonZeroAgentExitCodeError |
| vulnerable-secret | 1.0 |  |  | 17s | 129,197 (117,888) | 2,236 | $0.0034 |  |
| winning-avg-corewars | 1.0 |  |  | 26m 39s | 6,388,731 (6,343,680) | 131,936 | $0.1050 |  |
| write-compressor | 1.0 |  |  | 3m 10s | 470,536 (466,432) | 35,105 | $0.0231 |  |
