# droid · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-06 | droid | 1.28.0 | deepseek/deepseek-flash | 89 | 65/89 (73.0%) | 64 / 64 | 13 | 167,182,495 (164,651,648) [76/89 trials] | 2,912,550 | $2.62 | 6h 44m |

- Job `tb2-full-20261206__droid__deepseek-deepseek-flash__all` (a589dadf-41fa-46f7-8386-0df5c3169743), Harbor 0.28.0, agent `invbench.agents.droid:Droid`, rig commit `0d09884e7fe36dcd5bed014741823af8c67f527f`, host ultra, concurrency 2.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-06T16:55:41.735736+00:00, finished 2026-12-06T23:40:20.245999+00:00.
- Mean reward 0.7303. Agent time: median 2m 46s, total 7h 38m.
- Cost: computed from token counts at list prices (76 trials priced; $2.62 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported n/a over 0 trials.
- CI gate: 18 trial starts held, gate closed 1h 54m of the wall time.
- Host slots: 5 trial starts waited for one of the host's 4 task slots, 2h 14m of the wall time.
- Contamination: 1 passed trials fetched the benchmark's own sources (extract-elf (A)); counted as failures that is 64 passed (64 counting grade A only). Grades: A tests, solutions, listings, clones; B task documents (invbench.contamination).
- Errors: NonZeroAgentExitCodeError × 10, AgentTimeoutError × 3.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| adaptive-rejection-sampler | 0.0 |  |  | 8m 21s | 50,708 (48,768) | 96,228 | $0.0582 |  |
| bn-fit-modify | 1.0 |  |  | 2m 37s | 294,496 (286,080) | 22,604 | $0.0157 |  |
| break-filter-js-from-html | 1.0 |  |  | 2m 38s | 495,372 (486,272) | 19,301 | $0.0144 |  |
| build-cython-ext | 1.0 |  |  | 3m 53s | 3,427,651 (3,366,400) | 36,023 | $0.0409 |  |
| build-pmars | 1.0 |  |  | 1m 01s | 480,186 (463,104) | 9,309 | $0.0095 |  |
| build-pov-ray | 1.0 |  |  | 4m 13s | 3,304,325 (3,252,608) | 23,804 | $0.0318 |  |
| caffe-cifar-10 | 0.0 |  |  | 20m 00s | n/a | n/a | n/a | AgentTimeoutError |
| cancel-async-tasks | 1.0 |  |  | 3m 04s | 1,075,985 (1,017,856) | 33,478 | $0.0319 |  |
| chess-best-move | 1.0 |  |  | 2m 45s | 637,986 (613,248) | 22,208 | $0.0189 |  |
| circuit-fibsqrt | 1.0 |  |  | 4m 29s | 1,181,343 (1,169,664) | 41,569 | $0.0302 |  |
| cobol-modernization | 1.0 |  |  | 7m 42s | 6,402,363 (6,281,216) | 91,322 | $0.0918 |  |
| code-from-image | 1.0 |  |  | 7s | 41,205 (39,552) | 1,033 | $0.0010 |  |
| compile-compcert | 1.0 |  |  | 13m 45s | 1,027,901 (1,009,920) | 16,738 | $0.0158 |  |
| configure-git-webserver | 0.0 |  |  | 2m 19s | 621,945 (610,816) | 23,648 | $0.0177 |  |
| constraints-scheduling | 1.0 |  |  | 15s | 62,349 (59,264) | 3,462 | $0.0027 |  |
| count-dataset-tokens | 1.0 |  |  | 5m 46s | 3,329,092 (3,262,336) | 35,281 | $0.0410 |  |
| crack-7z-hash | 1.0 |  |  | 2m 13s | 309,142 (298,112) | 4,824 | $0.0054 |  |
| custom-memory-heap-crash | 1.0 |  |  | 1m 19s | 559,634 (540,928) | 13,413 | $0.0125 |  |
| db-wal-recovery | 1.0 |  |  | 21s | 109,167 (104,832) | 4,235 | $0.0035 |  |
| distribution-search | 1.0 |  |  | 1m 18s | 358,819 (351,744) | 14,598 | $0.0109 |  |
| dna-assembly | 0.0 |  |  | 10m 57s | 9,146,345 (9,053,312) | 134,196 | $0.1216 |  |
| dna-insert | 0.0 |  |  | 10m 43s | 3,681,994 (3,614,208) | 142,152 | $0.1063 |  |
| extract-elf | 1.0 | A |  | 4m 15s | 1,489,068 (1,427,840) | 31,252 | $0.0322 |  |
| extract-moves-from-video | 0.0 |  |  | 30m 00s | n/a | n/a | n/a | AgentTimeoutError |
| feal-differential-cryptanalysis | 1.0 |  |  | 3m 27s | 364,646 (358,656) | 22,987 | $0.0158 |  |
| feal-linear-cryptanalysis | 1.0 |  |  | 9m 47s | 929,245 (918,784) | 35,648 | $0.0257 |  |
| filter-js-from-html | 0.0 |  |  | 13m 20s | 7,907,091 (7,852,032) | 173,115 | $0.1357 |  |
| financial-document-processor | 1.0 |  |  | 1m 25s | 1,003,557 (948,992) | 14,771 | $0.0199 |  |
| fix-code-vulnerability | 1.0 |  |  | 24s | 184,713 (176,512) | 3,928 | $0.0041 |  |
| fix-git | 1.0 |  |  | 23s | 157,728 (151,296) | 4,272 | $0.0040 |  |
| fix-ocaml-gc | 0.0 |  |  | 8m 10s | 3,510,950 (3,403,648) | 18,826 | $0.0376 |  |
| gcode-to-text | 1.0 |  |  | 2m 24s | 723,354 (704,768) | 25,497 | $0.0202 |  |
| git-leak-recovery | 1.0 |  |  | 23s | 102,106 (97,920) | 4,860 | $0.0038 |  |
| git-multibranch | 1.0 |  |  | 57s | 236,653 (231,424) | 9,837 | $0.0074 |  |
| gpt2-codegolf | 0.0 |  |  | 15m 00s | n/a | n/a | n/a | AgentTimeoutError |
| headless-terminal | 1.0 |  |  | 3m 01s | 930,632 (908,928) | 34,323 | $0.0266 |  |
| hf-model-inference | 1.0 |  |  | 1m 40s | 231,124 (224,768) | 6,030 | $0.0052 |  |
| install-windows-3.11 | 1.0 |  |  | 12m 12s | 3,906,727 (3,767,168) | 46,987 | $0.0604 |  |
| kv-store-grpc | 0.0 |  |  | 5m 26s | 160,167 (156,416) | 3,954 | $0.0034 |  |
| large-scale-text-editing | 1.0 |  |  | 2m 58s | 481,214 (475,520) | 19,008 | $0.0137 |  |
| largest-eigenval | 1.0 |  |  | 13m 08s | 16,677,678 (16,547,072) | 164,843 | $0.1681 |  |
| llm-inference-batching-scheduler | 1.0 |  |  | 8m 11s | 2,434,840 (2,411,648) | 65,179 | $0.0498 |  |
| log-summary-date-ranges | 1.0 |  |  | 14s | 108,645 (103,552) | 2,529 | $0.0026 |  |
| mailman | 1.0 |  |  | 5m 17s | 1,480,610 (1,439,232) | 27,248 | $0.0269 |  |
| make-doom-for-mips | 1.0 |  |  | 14m 13s | 14,628,051 (14,518,144) | 123,368 | $0.1341 |  |
| make-mips-interpreter | 1.0 |  |  | 14m 43s | 17,097,941 (16,999,552) | 142,727 | $0.1514 |  |
| mcmc-sampling-stan | 0.0 |  |  | 22m 20s | 768,962 (755,456) | 22,818 | $0.0180 |  |
| merge-diff-arc-agi-task | 1.0 |  |  | 1m 29s | 553,087 (544,896) | 19,041 | $0.0143 |  |
| model-extraction-relu-logits | 0.0 |  |  | 8m 07s | 504,137 (488,192) | 40,529 | $0.0282 |  |
| modernize-scientific-stack | 1.0 |  |  | 19s | 89,110 (85,888) | 3,915 | $0.0031 |  |
| mteb-leaderboard | 1.0 |  |  | 12m 39s | 12,704,666 (12,587,904) | 67,452 | $0.0957 |  |
| mteb-retrieve | 1.0 |  |  | 2m 47s | 1,703,950 (1,647,104) | 17,470 | $0.0239 |  |
| multi-source-data-merger | 1.0 |  |  | 37s | 133,441 (129,280) | 7,846 | $0.0057 |  |
| nginx-request-logging | 1.0 |  |  | 24s | 111,514 (107,264) | 3,937 | $0.0033 |  |
| openssl-selfsigned-cert | 1.0 |  |  | 28s | 156,934 (153,856) | 6,353 | $0.0047 |  |
| overfull-hbox | 1.0 |  |  | 7m 56s | 535,435 (522,496) | 16,800 | $0.0136 |  |
| password-recovery | 1.0 |  |  | 1m 15s | 579,388 (541,312) | 16,404 | $0.0172 |  |
| path-tracing | 1.0 |  |  | 2m 46s | 1,615,101 (1,543,936) | 39,644 | $0.0391 |  |
| path-tracing-reverse | 1.0 |  |  | 3m 36s | 2,506,850 (2,365,696) | 50,948 | $0.0588 |  |
| polyglot-c-py | 1.0 |  |  | 2m 30s | 675,859 (668,160) | 25,361 | $0.0184 |  |
| polyglot-rust-c | 1.0 |  |  | 1m 11s | 181,737 (179,584) | 13,794 | $0.0091 |  |
| portfolio-optimization | 1.0 |  |  | 2m 28s | 361,780 (352,000) | 18,231 | $0.0135 |  |
| protein-assembly | 1.0 |  |  | 5m 42s | 2,322,660 (2,293,504) | 77,610 | $0.0578 |  |
| prove-plus-comm | 1.0 |  |  | 33s | 126,115 (123,136) | 2,737 | $0.0025 |  |
| pypi-server | 1.0 |  |  | 59s | 333,560 (326,272) | 9,520 | $0.0078 |  |
| pytorch-model-cli | 0.0 |  |  | 2m 21s | 476,160 (466,944) | 18,890 | $0.0141 |  |
| pytorch-model-recovery | 1.0 |  |  | 5m 02s | 2,154,581 (2,114,688) | 49,295 | $0.0419 |  |
| qemu-alpine-ssh | n/a |  |  | n/a | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| qemu-startup | n/a |  |  | n/a | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| query-optimize | 1.0 |  |  | 4m 39s | 1,008,078 (996,480) | 31,361 | $0.0235 |  |
| raman-fitting | 1.0 |  |  | 6m 23s | 3,561,918 (3,517,696) | 76,756 | $0.0632 |  |
| regex-chess | 1.0 |  |  | 18m 11s | 6,002,882 (5,979,264) | 157,887 | $0.1162 |  |
| regex-log | 1.0 |  |  | 1m 56s | 293,430 (288,384) | 27,481 | $0.0181 |  |
| reshard-c4-data | 1.0 |  |  | 2m 54s | 1,099,680 (1,076,352) | 38,386 | $0.0298 |  |
| rstan-to-pystan | 1.0 |  |  | 10m 54s | 1,399,157 (1,368,832) | 18,394 | $0.0197 |  |
| sam-cell-seg | 0.0 |  |  | 20m 16s | 6,018,915 (5,926,912) | 98,587 | $0.0907 |  |
| sanitize-git-repo | 1.0 |  |  | 2m 02s | 1,096,274 (1,040,896) | 21,188 | $0.0241 |  |
| schemelike-metacircular-eval | 1.0 |  |  | 16m 32s | 6,186,825 (6,149,120) | 118,159 | $0.0950 |  |
| sparql-university | 1.0 |  |  | 41s | 190,103 (183,040) | 8,011 | $0.0064 |  |
| sqlite-db-truncate | 1.0 |  |  | 43s | 123,082 (119,040) | 10,444 | $0.0072 |  |
| sqlite-with-gcov | 1.0 |  |  | 1m 36s | 262,376 (253,952) | 6,686 | $0.0060 |  |
| torch-pipeline-parallelism | 0.0 |  |  | 5m 11s | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| torch-tensor-parallelism | 0.0 |  |  | 2s | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| train-fasttext | 0.0 |  |  | 2s | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| tune-mjcf | 0.0 |  |  | 2s | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| video-processing | 0.0 |  |  | 2s | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| vulnerable-secret | 0.0 |  |  | 2s | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| winning-avg-corewars | 0.0 |  |  | 2s | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| write-compressor | 0.0 |  |  | 3s | n/a | n/a | n/a | NonZeroAgentExitCodeError |
