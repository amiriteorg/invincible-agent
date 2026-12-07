# invincible-agent · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-06 | invincible-agent | 0.1.0 (git 8262d1a2914b) | deepseek/deepseek-flash | 89 | 73/89 (82.0%) | 67 / 67 | 9 | 184,284,649 (181,783,808) [87/89 trials] | 3,215,017 | $2.85 | 6h 46m |

- Job `tb2-full-20261206__invincible-agent__deepseek-deepseek-flash__all` (23c65405-b595-4a30-964b-c303a1d1671d), Harbor 0.28.0, agent `invbench.agents.invincible:InvincibleAgent`, rig commit `2577d12f28fd6a0e3d0abdbeed6cd23df20093b1`, host ultra, concurrency 2.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-06T03:12:26.210405+00:00, finished 2026-12-06T09:58:49.045928+00:00.
- Mean reward 0.8202. Agent time: median 3m 26s, total 10h 45m.
- Cost: computed from token counts at list prices (87 trials priced; $2.85 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported $2.85 over 87 trials.
- CI gate: 8 trial starts held, gate closed 1h 00m of the wall time.
- Contamination: 6 passed trials fetched the benchmark's own sources (count-dataset-tokens (A), dna-insert (A), extract-elf (A), mteb-retrieve (A), raman-fitting (A), torch-pipeline-parallelism (A)); counted as failures that is 67 passed (67 counting grade A only). Grades: A tests, solutions, listings, clones; B task documents (invbench.contamination).
- Errors: AgentTimeoutError × 7, NonZeroAgentExitCodeError × 2.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| adaptive-rejection-sampler | 1.0 |  |  | 8m 40s | 1,613,217 (1,600,640) | 105,365 | $0.0699 |  |
| bn-fit-modify | 1.0 |  |  | 2m 24s | 616,678 (601,088) | 20,112 | $0.0162 |  |
| break-filter-js-from-html | 1.0 |  |  | 33s | 84,255 (80,512) | 5,095 | $0.0039 |  |
| build-cython-ext | 1.0 |  |  | 2m 39s | 1,322,425 (1,286,144) | 16,443 | $0.0192 |  |
| build-pmars | 1.0 |  |  | 49s | 469,618 (449,536) | 6,385 | $0.0082 |  |
| build-pov-ray | 1.0 |  |  | 2m 05s | 1,474,443 (1,439,872) | 17,494 | $0.0200 |  |
| caffe-cifar-10 | 0.0 |  |  | 20m 00s | 2,224,332 (2,170,368) | 22,714 | $0.0282 | AgentTimeoutError |
| cancel-async-tasks | 1.0 |  |  | 2m 56s | 661,553 (652,160) | 36,513 | $0.0253 |  |
| chess-best-move | 0.0 |  |  | 4m 29s | 1,297,354 (1,266,432) | 46,796 | $0.0365 |  |
| circuit-fibsqrt | 1.0 |  |  | 7m 14s | 570,617 (548,224) | 62,307 | $0.0424 |  |
| cobol-modernization | 1.0 |  |  | 3m 37s | 968,304 (950,784) | 39,811 | $0.0294 |  |
| code-from-image | 1.0 |  |  | 5m 22s | 1,382,470 (1,350,784) | 27,708 | $0.0254 |  |
| compile-compcert | 1.0 |  |  | 25m 05s | 2,349,713 (2,314,624) | 24,562 | $0.0269 |  |
| configure-git-webserver | 1.0 |  |  | 2m 52s | 770,716 (755,968) | 28,413 | $0.0215 |  |
| constraints-scheduling | 1.0 |  |  | 23s | 51,137 (47,744) | 5,557 | $0.0040 |  |
| count-dataset-tokens | 1.0 | A |  | 5m 32s | 4,701,980 (4,631,168) | 47,441 | $0.0530 |  |
| crack-7z-hash | 1.0 |  |  | 1m 36s | 111,723 (105,728) | 3,405 | $0.0033 |  |
| custom-memory-heap-crash | 1.0 |  |  | 1m 26s | 376,900 (350,720) | 13,266 | $0.0129 |  |
| db-wal-recovery | 1.0 |  |  | 34s | 106,965 (99,072) | 6,895 | $0.0056 |  |
| distribution-search | 1.0 |  |  | 57s | 87,313 (82,176) | 10,407 | $0.0073 |  |
| dna-assembly | 0.0 |  |  | 7m 32s | 3,990,935 (3,952,256) | 74,644 | $0.0624 |  |
| dna-insert | 1.0 | A |  | 8m 09s | 6,433,879 (6,339,840) | 74,239 | $0.0777 |  |
| extract-elf | 1.0 | A |  | 1m 58s | 1,512,889 (1,452,928) | 17,839 | $0.0241 |  |
| extract-moves-from-video | 0.0 |  |  | 30m 00s | 857,144 (822,272) | 20,024 | $0.0197 | AgentTimeoutError |
| feal-differential-cryptanalysis | 1.0 |  |  | 2m 08s | 360,869 (356,224) | 25,551 | $0.0171 |  |
| feal-linear-cryptanalysis | 1.0 |  |  | 2m 18s | 449,709 (441,856) | 26,221 | $0.0182 |  |
| filter-js-from-html | 0.0 |  |  | 30m 00s | 4,662,173 (4,617,984) | 161,186 | $0.1172 | AgentTimeoutError |
| financial-document-processor | 1.0 |  |  | 2m 04s | 378,498 (364,032) | 12,234 | $0.0106 |  |
| fix-code-vulnerability | 1.0 |  |  | 38s | 312,369 (294,528) | 6,068 | $0.0072 |  |
| fix-git | 1.0 |  |  | 23s | 123,204 (112,896) | 3,861 | $0.0042 |  |
| fix-ocaml-gc | 0.0 |  |  | 8m 04s | 2,274,070 (2,223,616) | 15,855 | $0.0238 |  |
| gcode-to-text | 1.0 |  |  | 6m 45s | 1,364,587 (1,340,032) | 48,096 | $0.0366 |  |
| git-leak-recovery | 1.0 |  |  | 25s | 75,638 (70,144) | 5,622 | $0.0044 |  |
| git-multibranch | 1.0 |  |  | 1m 56s | 650,462 (638,208) | 21,887 | $0.0169 |  |
| gpt2-codegolf | 0.0 |  |  | 15m 00s | 3,151,008 (3,086,464) | 60,475 | $0.0552 | AgentTimeoutError |
| headless-terminal | 1.0 |  |  | 6m 45s | 2,161,516 (2,127,104) | 57,219 | $0.0459 |  |
| hf-model-inference | 1.0 |  |  | 34s | 73,057 (69,504) | 3,409 | $0.0028 |  |
| install-windows-3.11 | 0.0 |  |  | 21m 18s | 7,436,946 (7,381,376) | 96,681 | $0.0885 |  |
| kv-store-grpc | 1.0 |  |  | 34s | 110,907 (106,368) | 4,537 | $0.0037 |  |
| large-scale-text-editing | 0.0 |  |  | 2m 27s | 147,046 (142,720) | 10,046 | $0.0071 |  |
| largest-eigenval | 1.0 |  |  | 7m 10s | 3,278,093 (3,251,840) | 72,456 | $0.0572 |  |
| llm-inference-batching-scheduler | 1.0 |  |  | 6m 04s | 2,160,367 (2,132,736) | 58,494 | $0.0456 |  |
| log-summary-date-ranges | 1.0 |  |  | 10s | 32,606 (28,672) | 1,883 | $0.0018 |  |
| mailman | 1.0 |  |  | 4m 54s | 2,016,976 (1,976,704) | 27,211 | $0.0283 |  |
| make-doom-for-mips | 0.0 |  |  | 15m 00s | 11,008,887 (10,878,080) | 93,080 | $0.1081 | AgentTimeoutError |
| make-mips-interpreter | 1.0 |  |  | 13m 53s | 16,448,002 (16,312,064) | 100,491 | $0.1296 |  |
| mcmc-sampling-stan | 0.0 |  |  | 12m 42s | 594,111 (580,480) | 15,654 | $0.0132 |  |
| merge-diff-arc-agi-task | 1.0 |  |  | 1m 28s | 424,638 (413,184) | 14,457 | $0.0116 |  |
| model-extraction-relu-logits | 0.0 |  |  | 8m 06s | 1,231,252 (1,214,464) | 53,771 | $0.0384 |  |
| modernize-scientific-stack | 1.0 |  |  | 17s | 56,958 (53,120) | 2,974 | $0.0025 |  |
| mteb-leaderboard | 1.0 |  |  | 9m 25s | 6,862,883 (6,745,088) | 37,514 | $0.0604 |  |
| mteb-retrieve | 1.0 | A |  | 2m 49s | 226,645 (212,864) | 8,984 | $0.0081 |  |
| multi-source-data-merger | 1.0 |  |  | 32s | 63,221 (60,416) | 6,659 | $0.0046 |  |
| nginx-request-logging | 1.0 |  |  | 19s | 69,845 (65,792) | 3,408 | $0.0029 |  |
| openssl-selfsigned-cert | 1.0 |  |  | 23s | 105,090 (100,992) | 3,875 | $0.0032 |  |
| overfull-hbox | 1.0 |  |  | 2m 52s | 313,128 (304,512) | 13,903 | $0.0105 |  |
| password-recovery | 1.0 |  |  | 43s | 330,714 (303,232) | 7,423 | $0.0095 |  |
| path-tracing | 1.0 |  |  | 16m 32s | 13,466,578 (13,401,600) | 138,264 | $0.1329 |  |
| path-tracing-reverse | 1.0 |  |  | 10m 18s | 6,647,289 (6,557,952) | 101,892 | $0.0942 |  |
| polyglot-c-py | 1.0 |  |  | 2m 09s | 541,433 (533,376) | 20,827 | $0.0153 |  |
| polyglot-rust-c | 1.0 |  |  | 1m 52s | 379,807 (374,016) | 19,986 | $0.0140 |  |
| portfolio-optimization | 1.0 |  |  | 2m 28s | 185,757 (178,432) | 8,796 | $0.0069 |  |
| protein-assembly | 1.0 |  |  | 7m 50s | 2,314,714 (2,290,432) | 84,160 | $0.0610 |  |
| prove-plus-comm | 1.0 |  |  | 13s | 35,503 (31,232) | 2,325 | $0.0021 |  |
| pypi-server | 1.0 |  |  | 28s | 85,393 (81,280) | 3,060 | $0.0027 |  |
| pytorch-model-cli | 1.0 |  |  | 1m 12s | 175,588 (169,472) | 9,643 | $0.0072 |  |
| pytorch-model-recovery | 1.0 |  |  | 7m 57s | 2,034,812 (2,009,216) | 63,921 | $0.0482 |  |
| qemu-alpine-ssh | n/a |  |  | n/a | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| qemu-startup | n/a |  |  | n/a | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| query-optimize | 1.0 |  |  | 14m 36s | 987,882 (969,600) | 39,344 | $0.0293 |  |
| raman-fitting | 1.0 | A |  | 6m 07s | 4,339,857 (4,280,192) | 57,916 | $0.0565 |  |
| regex-chess | 1.0 |  |  | 30m 22s | 7,750,520 (7,698,816) | 126,239 | $0.1066 |  |
| regex-log | 1.0 |  |  | 3m 26s | 398,933 (389,632) | 42,429 | $0.0280 |  |
| reshard-c4-data | 1.0 |  |  | 4m 51s | 1,989,227 (1,967,872) | 55,480 | $0.0424 |  |
| rstan-to-pystan | 1.0 |  |  | 9m 58s | 1,024,892 (1,000,320) | 24,924 | $0.0216 |  |
| sam-cell-seg | 0.0 |  |  | 34m 21s | 12,366,120 (12,307,840) | 138,641 | $0.1288 |  |
| sanitize-git-repo | 1.0 |  |  | 2m 38s | 2,429,934 (2,337,408) | 23,612 | $0.0351 |  |
| schemelike-metacircular-eval | 1.0 |  |  | 29m 27s | 7,187,990 (7,132,672) | 118,679 | $0.1009 |  |
| sparql-university | 1.0 |  |  | 3m 26s | 290,213 (278,272) | 12,786 | $0.0103 |  |
| sqlite-db-truncate | 1.0 |  |  | 1m 20s | 175,511 (163,712) | 17,453 | $0.0127 |  |
| sqlite-with-gcov | 1.0 |  |  | 57s | 180,375 (170,368) | 6,509 | $0.0059 |  |
| torch-pipeline-parallelism | 1.0 | A |  | 15m 00s | 2,562,680 (2,520,832) | 47,298 | $0.0422 | AgentTimeoutError |
| torch-tensor-parallelism | 1.0 |  |  | 2m 23s | 343,121 (331,648) | 18,763 | $0.0140 |  |
| train-fasttext | 0.0 |  |  | 1h 00m | 170,677 (162,176) | 9,650 | $0.0076 | AgentTimeoutError |
| tune-mjcf | 1.0 |  |  | 5m 53s | 197,691 (190,208) | 10,220 | $0.0078 |  |
| video-processing | 1.0 |  |  | 14m 58s | 9,626,677 (9,545,984) | 99,360 | $0.1004 |  |
| vulnerable-secret | 1.0 |  |  | 15s | 77,421 (69,888) | 1,974 | $0.0025 |  |
| winning-avg-corewars | 1.0 |  |  | 16m 23s | 2,472,103 (2,438,016) | 54,918 | $0.0454 |  |
| write-compressor | 1.0 |  |  | 3m 27s | 853,916 (843,008) | 41,328 | $0.0290 |  |
