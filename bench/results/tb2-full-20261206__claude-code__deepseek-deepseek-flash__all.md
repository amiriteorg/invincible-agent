# claude-code · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-06 | claude-code | 2.1.337 | deepseek/deepseek-flash | 89 | 73/89 (82.0%) | 63 / 63 | 7 | 187,786,514 (184,879,232) [87/89 trials] | 3,128,087 | $2.87 | 5h 54m |

- Job `tb2-full-20261206__claude-code__deepseek-deepseek-flash__all` (3e6f005c-4450-493e-84be-1e8572c73d87), Harbor 0.28.0, agent `claude-code`, rig commit `2577d12f28fd6a0e3d0abdbeed6cd23df20093b1`, host ultra, concurrency 2.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-06T03:12:24.982251+00:00, finished 2026-12-06T09:07:23.741709+00:00.
- Mean reward 0.8202. Agent time: median 2m 06s, total 8h 31m.
- Cost: computed from token counts at list prices (87 trials priced; $2.87 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported $4.29 over 74 trials.
- CI gate: 9 trial starts held, gate closed 57m 29s of the wall time.
- Contamination: 10 passed trials fetched the benchmark's own sources (count-dataset-tokens (A), extract-elf (A), extract-moves-from-video (A), headless-terminal (A), install-windows-3.11 (A), mteb-leaderboard (A), mteb-retrieve (A), raman-fitting (A), torch-pipeline-parallelism (A), video-processing (A)); counted as failures that is 63 passed (63 counting grade A only). Grades: A tests, solutions, listings, clones; B task documents (invbench.contamination).
- Errors: NonZeroAgentExitCodeError × 3, AgentTimeoutError × 3, VerifierTimeoutError × 1.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| adaptive-rejection-sampler | 0.0 |  |  | 11m 43s | 7,306,495 (7,266,432) | 120,079 | $0.0999 |  |
| bn-fit-modify | 1.0 |  |  | 48s | 178,748 (161,536) | 7,528 | $0.0076 |  |
| break-filter-js-from-html | 1.0 |  |  | 43s | 204,439 (189,184) | 8,189 | $0.0078 |  |
| build-cython-ext | 1.0 |  |  | 3m 30s | 1,268,801 (1,229,440) | 15,589 | $0.0189 |  |
| build-pmars | 1.0 |  |  | 37s | 291,157 (267,136) | 5,850 | $0.0079 |  |
| build-pov-ray | 1.0 |  |  | 1m 10s | 853,436 (815,872) | 10,946 | $0.0146 |  |
| caffe-cifar-10 | 0.0 |  |  | 1m 38s | 236,379 (214,912) | 11,653 | $0.0109 | NonZeroAgentExitCodeError |
| cancel-async-tasks | 1.0 |  |  | 1m 34s | 294,385 (279,040) | 18,442 | $0.0142 |  |
| chess-best-move | 1.0 |  |  | 1m 28s | 364,237 (345,472) | 14,935 | $0.0128 |  |
| circuit-fibsqrt | 1.0 |  |  | 7m 50s | 1,347,415 (1,324,288) | 54,912 | $0.0404 |  |
| cobol-modernization | 1.0 |  |  | 7m 47s | 2,628,519 (2,597,248) | 79,607 | $0.0602 |  |
| code-from-image | 1.0 |  |  | 6s | 63,434 (50,304) | 702 | $0.0025 |  |
| compile-compcert | 1.0 |  |  | 16m 40s | 2,758,993 (2,719,104) | 33,013 | $0.0339 |  |
| configure-git-webserver | 0.0 |  |  | 1m 36s | 327,326 (307,712) | 15,714 | $0.0133 |  |
| constraints-scheduling | 1.0 |  |  | 28s | 120,951 (105,344) | 6,030 | $0.0063 |  |
| count-dataset-tokens | 1.0 | A |  | 2m 06s | 802,610 (772,736) | 16,010 | $0.0164 |  |
| crack-7z-hash | 1.0 |  |  | 1m 30s | 204,705 (187,776) | 2,630 | $0.0047 |  |
| custom-memory-heap-crash | 1.0 |  |  | 1m 11s | 381,265 (357,504) | 10,258 | $0.0108 |  |
| db-wal-recovery | 1.0 |  |  | 22s | 131,071 (113,536) | 4,318 | $0.0056 |  |
| distribution-search | 1.0 |  |  | 1m 10s | 306,389 (287,744) | 12,837 | $0.0114 |  |
| dna-assembly | 0.0 |  |  | 8m 27s | 2,075,357 (2,017,408) | 108,077 | $0.0796 |  |
| dna-insert | 1.0 |  |  | 6m 35s | 1,495,279 (1,467,904) | 84,143 | $0.0590 |  |
| extract-elf | 1.0 | A |  | 1m 39s | 554,806 (516,736) | 16,479 | $0.0171 |  |
| extract-moves-from-video | 1.0 | A |  | 13m 41s | 8,870,137 (8,758,912) | 54,388 | $0.0756 |  |
| feal-differential-cryptanalysis | 1.0 |  |  | 3m 12s | 401,471 (385,664) | 36,250 | $0.0253 |  |
| feal-linear-cryptanalysis | 1.0 |  |  | 1m 47s | 174,643 (157,952) | 23,773 | $0.0172 |  |
| filter-js-from-html | n/a | A |  | 11m 53s | 15,239,293 (15,132,032) | 69,210 | $0.1030 | VerifierTimeoutError |
| financial-document-processor | 1.0 |  |  | 1m 01s | 670,271 (636,288) | 8,951 | $0.0124 |  |
| fix-code-vulnerability | 1.0 |  |  | 19s | 126,448 (109,440) | 2,858 | $0.0046 |  |
| fix-git | 1.0 |  |  | 17s | 152,942 (136,704) | 2,299 | $0.0042 |  |
| fix-ocaml-gc | 1.0 |  |  | 23m 05s | 4,060,585 (3,993,216) | 32,772 | $0.0417 |  |
| gcode-to-text | 0.0 |  |  | 5m 51s | 2,513,134 (2,475,520) | 65,795 | $0.0525 |  |
| git-leak-recovery | 1.0 |  |  | 28s | 116,826 (98,816) | 6,237 | $0.0067 |  |
| git-multibranch | 1.0 |  |  | 1m 34s | 425,036 (405,376) | 18,856 | $0.0155 |  |
| gpt2-codegolf | 0.0 |  |  | 15m 00s | 8,545,393 (8,482,176) | 89,513 | $0.0886 | AgentTimeoutError |
| headless-terminal | 1.0 | A |  | 3m 06s | 1,065,175 (1,040,384) | 31,022 | $0.0255 |  |
| hf-model-inference | 1.0 |  |  | 40s | 181,481 (166,784) | 4,377 | $0.0053 |  |
| install-windows-3.11 | 1.0 | A |  | 9m 04s | 3,650,882 (3,600,256) | 42,723 | $0.0440 |  |
| kv-store-grpc | 1.0 |  |  | 24s | 152,447 (136,320) | 3,473 | $0.0049 |  |
| large-scale-text-editing | 1.0 |  |  | 1m 10s | 168,653 (153,600) | 7,598 | $0.0073 |  |
| largest-eigenval | 1.0 |  |  | 9m 03s | 6,784,136 (6,732,672) | 101,741 | $0.0890 |  |
| llm-inference-batching-scheduler | 1.0 |  |  | 5m 25s | 946,059 (918,272) | 65,405 | $0.0462 |  |
| log-summary-date-ranges | 1.0 |  |  | 10s | 85,533 (70,528) | 1,699 | $0.0035 |  |
| mailman | 1.0 |  |  | 6m 25s | 4,814,242 (4,733,696) | 42,637 | $0.0519 |  |
| make-doom-for-mips | 1.0 |  |  | 15m 00s | 13,723,544 (13,590,016) | 116,173 | $0.1305 | AgentTimeoutError |
| make-mips-interpreter | 1.0 |  |  | 13m 00s | 13,530,566 (13,437,440) | 126,607 | $0.1302 |  |
| mcmc-sampling-stan | 0.0 |  |  | 27m 30s | 1,512,780 (1,479,552) | 38,719 | $0.0327 |  |
| merge-diff-arc-agi-task | 1.0 |  |  | 47s | 298,971 (280,576) | 9,219 | $0.0091 |  |
| model-extraction-relu-logits | 1.0 |  |  | 3m 05s | 621,878 (596,224) | 29,216 | $0.0232 |  |
| modernize-scientific-stack | 1.0 |  |  | 15s | 87,800 (72,576) | 2,480 | $0.0040 |  |
| mteb-leaderboard | 1.0 | A |  | 3m 02s | 584,056 (559,744) | 11,007 | $0.0119 |  |
| mteb-retrieve | 1.0 | A |  | 2m 17s | 521,001 (491,904) | 11,847 | $0.0129 |  |
| multi-source-data-merger | 1.0 |  |  | 37s | 116,532 (102,400) | 7,758 | $0.0071 |  |
| nginx-request-logging | 1.0 |  |  | 20s | 140,963 (126,208) | 2,838 | $0.0043 |  |
| openssl-selfsigned-cert | 1.0 |  |  | 17s | 110,153 (96,512) | 3,526 | $0.0045 |  |
| overfull-hbox | 1.0 |  |  | 1m 44s | 274,411 (252,288) | 13,211 | $0.0120 |  |
| password-recovery | 1.0 |  |  | 41s | 237,221 (209,920) | 9,870 | $0.0106 |  |
| path-tracing | 1.0 |  |  | 2m 42s | 1,110,214 (1,046,784) | 33,348 | $0.0327 |  |
| path-tracing-reverse | 1.0 |  |  | 4m 11s | 1,013,888 (950,528) | 63,829 | $0.0507 |  |
| polyglot-c-py | 0.0 |  |  | 2m 20s | 383,895 (367,616) | 16,478 | $0.0134 |  |
| polyglot-rust-c | 1.0 |  |  | 49s | 89,911 (76,672) | 8,828 | $0.0075 |  |
| portfolio-optimization | 1.0 |  |  | 2m 57s | 488,800 (466,176) | 14,580 | $0.0135 |  |
| protein-assembly | 0.0 |  |  | 10m 23s | 4,722,363 (4,676,480) | 97,386 | $0.0793 |  |
| prove-plus-comm | 1.0 |  |  | 13s | 78,542 (65,024) | 2,044 | $0.0034 |  |
| pypi-server | 1.0 |  |  | 1m 33s | 561,047 (536,960) | 16,444 | $0.0151 |  |
| pytorch-model-cli | 0.0 |  |  | 1m 11s | 379,692 (359,936) | 14,201 | $0.0126 |  |
| pytorch-model-recovery | 1.0 |  |  | 39s | 82,153 (67,072) | 7,093 | $0.0067 |  |
| qemu-alpine-ssh | n/a |  |  | n/a | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| qemu-startup | n/a |  |  | n/a | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| query-optimize | 0.0 |  |  | 6m 18s | 314,439 (295,808) | 12,841 | $0.0114 |  |
| raman-fitting | 1.0 | A |  | 3m 51s | 1,438,560 (1,407,744) | 38,207 | $0.0318 |  |
| regex-chess | 1.0 |  |  | 12m 04s | 2,225,017 (2,178,560) | 91,846 | $0.0686 |  |
| regex-log | 1.0 |  |  | 1m 43s | 174,464 (160,640) | 21,223 | $0.0153 |  |
| reshard-c4-data | 1.0 |  |  | 3m 38s | 1,232,780 (1,200,640) | 44,370 | $0.0350 |  |
| rstan-to-pystan | 1.0 |  |  | 9m 48s | 3,251,850 (3,204,736) | 34,022 | $0.0371 |  |
| sam-cell-seg | 0.0 |  |  | 21m 36s | 7,701,726 (7,636,736) | 100,691 | $0.0931 |  |
| sanitize-git-repo | 1.0 |  |  | 48s | 364,786 (332,416) | 9,593 | $0.0116 |  |
| schemelike-metacircular-eval | 1.0 |  |  | 20m 16s | 9,877,177 (9,806,976) | 152,945 | $0.1317 |  |
| sparql-university | 1.0 |  |  | 43s | 217,595 (199,936) | 8,612 | $0.0084 |  |
| sqlite-db-truncate | 1.0 |  |  | 51s | 158,652 (144,128) | 10,665 | $0.0090 |  |
| sqlite-with-gcov | 1.0 |  |  | 2m 37s | 577,586 (548,224) | 13,198 | $0.0140 |  |
| torch-pipeline-parallelism | 1.0 | A |  | 3m 58s | 706,431 (676,992) | 22,853 | $0.0202 |  |
| torch-tensor-parallelism | 1.0 |  |  | 2m 06s | 248,959 (231,808) | 22,187 | $0.0166 |  |
| train-fasttext | 0.0 |  |  | 1h 00m | 992,412 (966,144) | 21,771 | $0.0199 | AgentTimeoutError |
| tune-mjcf | 1.0 |  |  | 10m 29s | 1,133,558 (1,107,840) | 32,013 | $0.0264 |  |
| video-processing | 1.0 | A |  | 16m 46s | 6,609,010 (6,545,024) | 88,877 | $0.0826 |  |
| vulnerable-secret | 1.0 |  |  | 13s | 136,820 (117,376) | 1,705 | $0.0043 |  |
| winning-avg-corewars | 1.0 |  |  | 39m 35s | 25,206,433 (25,104,768) | 324,026 | $0.2850 |  |
| write-compressor | 1.0 |  |  | 4m 23s | 1,206,894 (1,185,152) | 50,222 | $0.0369 |  |
