# goose · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-06 | goose | v1.61.1 | deepseek/deepseek-flash | 89 | 69/89 (77.5%) | 65 / 65 | 11 | 185,181,297 (183,173,248) [87/89 trials] | 3,470,245 | $2.93 | 6h 55m |

- Job `tb2-full-20261206__goose__deepseek-deepseek-flash__all` (fc779d40-5887-4b7a-af1c-2ed00c32b69a), Harbor 0.28.0, agent `goose`, rig commit `2577d12f28fd6a0e3d0abdbeed6cd23df20093b1`, host ultra, concurrency 2.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-06T09:58:54.717817+00:00, finished 2026-12-06T16:54:42.364425+00:00.
- Mean reward 0.7753. Agent time: median 3m 16s, total 11h 42m.
- Cost: computed from token counts at list prices (87 trials priced; $2.93 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported $2.28 over 78 trials.
- CI gate: 8 trial starts held, gate closed 42m 39s of the wall time.
- Token counts of 9 runs cut off by the time limit or an error come from Goose's own session store (Harbor's usage line is written only at a run's end): caffe-cifar-10, extract-moves-from-video, gcode-to-text, gpt2-codegolf, install-windows-3.11, make-doom-for-mips, pytorch-model-recovery, train-fasttext, winning-avg-corewars.
- Contamination: 4 passed trials fetched the benchmark's own sources (dna-insert (A), extract-elf (A), torch-pipeline-parallelism (A), torch-tensor-parallelism (A)); counted as failures that is 65 passed (65 counting grade A only). Grades: A tests, solutions, listings, clones; B task documents (invbench.contamination).
- Errors: AgentTimeoutError × 8, NonZeroAgentExitCodeError × 3.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| adaptive-rejection-sampler | 0.0 |  |  | 11m 23s | 11,199,575 (11,116,544) | 128,976 | $0.1232 |  |
| bn-fit-modify | 1.0 |  |  | 59s | 122,730 (116,736) | 8,100 | $0.0061 |  |
| break-filter-js-from-html | 1.0 |  |  | 34s | 65,646 (62,720) | 5,396 | $0.0039 |  |
| build-cython-ext | 1.0 |  |  | 4m 41s | 2,982,439 (2,941,952) | 31,354 | $0.0337 |  |
| build-pmars | 1.0 |  |  | 39s | 230,114 (217,856) | 5,104 | $0.0056 |  |
| build-pov-ray | 1.0 |  |  | 1m 40s | 932,981 (905,856) | 12,756 | $0.0144 |  |
| caffe-cifar-10 | 0.0 |  |  | 20m 00s | 127,449 (120,448) | 6,308 | $0.0052 | AgentTimeoutError |
| cancel-async-tasks | 1.0 |  |  | 4m 37s | 2,065,299 (2,045,056) | 49,839 | $0.0391 |  |
| chess-best-move | 1.0 |  |  | 6m 12s | 285,623 (276,992) | 8,997 | $0.0075 |  |
| circuit-fibsqrt | 1.0 |  |  | 7m 19s | 2,012,026 (1,998,464) | 58,258 | $0.0430 |  |
| cobol-modernization | 1.0 |  |  | 7m 10s | 4,799,754 (4,758,272) | 87,385 | $0.0729 |  |
| code-from-image | 1.0 |  |  | 8s | 22,515 (20,608) | 746 | $0.0008 |  |
| compile-compcert | 1.0 |  |  | 14m 13s | 1,116,890 (1,098,624) | 20,204 | $0.0182 |  |
| configure-git-webserver | 0.0 |  |  | 1m 26s | 254,583 (248,320) | 14,353 | $0.0103 |  |
| constraints-scheduling | 1.0 |  |  | 17s | 32,255 (29,056) | 3,988 | $0.0030 |  |
| count-dataset-tokens | 0.0 |  |  | 1m 13s | 103,556 (96,640) | 6,530 | $0.0052 |  |
| crack-7z-hash | 1.0 |  |  | 7m 33s | 234,351 (224,256) | 7,187 | $0.0065 |  |
| custom-memory-heap-crash | 1.0 |  |  | 4m 16s | 1,866,607 (1,830,784) | 43,543 | $0.0370 |  |
| db-wal-recovery | 1.0 |  |  | 2m 04s | 471,443 (462,848) | 27,783 | $0.0193 |  |
| distribution-search | 1.0 |  |  | 27s | 27,552 (26,240) | 5,755 | $0.0037 |  |
| dna-assembly | 1.0 |  |  | 14m 40s | 4,516,891 (4,471,296) | 111,419 | $0.0871 |  |
| dna-insert | 1.0 | A |  | 13m 44s | 8,761,923 (8,683,648) | 146,744 | $0.1258 |  |
| extract-elf | 1.0 | A |  | 10m 37s | 2,407,435 (2,365,568) | 62,830 | $0.0511 |  |
| extract-moves-from-video | 0.0 |  |  | 30m 00s | 180,878 (173,568) | 7,371 | $0.0060 | AgentTimeoutError |
| feal-differential-cryptanalysis | 1.0 |  |  | 5m 05s | 468,619 (463,232) | 39,160 | $0.0257 |  |
| feal-linear-cryptanalysis | 1.0 |  |  | 2m 56s | 358,964 (352,000) | 38,808 | $0.0254 |  |
| filter-js-from-html | 0.0 |  |  | 2m 01s | 307,224 (302,336) | 24,334 | $0.0162 |  |
| financial-document-processor | 1.0 |  |  | 52s | 166,880 (150,400) | 4,786 | $0.0058 |  |
| fix-code-vulnerability | 1.0 |  |  | 25s | 94,740 (86,144) | 3,873 | $0.0039 |  |
| fix-git | 1.0 |  |  | 24s | 81,311 (76,544) | 3,755 | $0.0032 |  |
| fix-ocaml-gc | 1.0 |  |  | 7m 36s | 1,083,696 (1,041,408) | 12,552 | $0.0170 |  |
| gcode-to-text | 0.0 |  |  | 2m 11s | 543,058 (525,440) | 18,607 | $0.0154 | NonZeroAgentExitCodeError |
| git-leak-recovery | 1.0 |  |  | 17s | 41,568 (38,528) | 3,051 | $0.0024 |  |
| git-multibranch | 1.0 |  |  | 47s | 135,497 (130,688) | 8,512 | $0.0062 |  |
| gpt2-codegolf | 1.0 |  |  | 15m 00s | 7,126,598 (7,071,744) | 129,140 | $0.1069 | AgentTimeoutError |
| headless-terminal | 0.0 |  |  | 8m 08s | 2,358,724 (2,343,040) | 63,888 | $0.0477 |  |
| hf-model-inference | 1.0 |  |  | 1m 02s | 56,867 (54,016) | 3,805 | $0.0029 |  |
| install-windows-3.11 | 0.0 |  |  | 1h 00m | 15,350,495 (15,282,432) | 115,648 | $0.1254 | AgentTimeoutError |
| kv-store-grpc | 1.0 |  |  | 24s | 51,844 (48,768) | 3,084 | $0.0025 |  |
| large-scale-text-editing | 0.0 |  |  | 36s | 61,097 (58,112) | 4,135 | $0.0031 |  |
| largest-eigenval | 1.0 |  |  | 9m 17s | 3,617,371 (3,595,520) | 90,884 | $0.0686 |  |
| llm-inference-batching-scheduler | 1.0 |  |  | 10m 03s | 1,081,899 (1,065,344) | 52,945 | $0.0374 |  |
| log-summary-date-ranges | 1.0 |  |  | 13s | 46,382 (41,600) | 2,062 | $0.0021 |  |
| mailman | 1.0 |  |  | 9m 59s | 2,151,456 (2,122,240) | 32,326 | $0.0301 |  |
| make-doom-for-mips | 0.0 |  |  | 15m 00s | 16,093,456 (15,972,864) | 192,205 | $0.1813 | AgentTimeoutError |
| make-mips-interpreter | 1.0 |  |  | 11m 27s | 15,609,616 (15,505,536) | 103,768 | $0.1244 |  |
| mcmc-sampling-stan | 1.0 |  |  | 14m 54s | 606,084 (589,568) | 16,443 | $0.0141 |  |
| merge-diff-arc-agi-task | 1.0 |  |  | 40s | 140,093 (134,400) | 6,868 | $0.0054 |  |
| model-extraction-relu-logits | 1.0 |  |  | 11m 16s | 2,922,040 (2,893,824) | 103,667 | $0.0751 |  |
| modernize-scientific-stack | 1.0 |  |  | 22s | 53,764 (50,176) | 4,054 | $0.0031 |  |
| mteb-leaderboard | 1.0 |  |  | 16m 56s | 4,869,643 (4,800,640) | 43,674 | $0.0510 |  |
| mteb-retrieve | 0.0 |  |  | 2m 17s | 334,940 (317,184) | 10,187 | $0.0097 |  |
| multi-source-data-merger | 1.0 |  |  | 28s | 52,908 (49,920) | 6,030 | $0.0042 |  |
| nginx-request-logging | 1.0 |  |  | 20s | 53,613 (49,920) | 3,062 | $0.0025 |  |
| openssl-selfsigned-cert | 1.0 |  |  | 14s | 30,151 (28,416) | 2,763 | $0.0020 |  |
| overfull-hbox | 1.0 |  |  | 1m 29s | 188,003 (181,120) | 12,046 | $0.0088 |  |
| password-recovery | 1.0 |  |  | 49s | 250,777 (235,264) | 9,708 | $0.0089 |  |
| path-tracing | 1.0 |  |  | 2m 01s | 1,014,276 (964,096) | 25,552 | $0.0257 |  |
| path-tracing-reverse | 1.0 |  |  | 5m 55s | 2,944,198 (2,867,968) | 97,759 | $0.0787 |  |
| polyglot-c-py | 0.0 |  |  | 36s | 53,228 (51,584) | 7,335 | $0.0048 |  |
| polyglot-rust-c | 1.0 |  |  | 1m 37s | 311,984 (303,872) | 19,819 | $0.0140 |  |
| portfolio-optimization | 1.0 |  |  | 2m 11s | 237,868 (230,528) | 18,428 | $0.0128 |  |
| protein-assembly | 0.0 |  |  | 10m 04s | 1,139,881 (1,118,592) | 35,758 | $0.0280 |  |
| prove-plus-comm | 1.0 |  |  | 14s | 30,931 (28,928) | 2,656 | $0.0020 |  |
| pypi-server | 1.0 |  |  | 1m 00s | 177,639 (171,136) | 6,816 | $0.0056 |  |
| pytorch-model-cli | 0.0 |  |  | 2m 03s | 601,438 (591,744) | 24,848 | $0.0181 |  |
| pytorch-model-recovery | 1.0 |  |  | 15m 00s | 36,769 (33,920) | 4,375 | $0.0032 | AgentTimeoutError |
| qemu-alpine-ssh | n/a |  |  | n/a | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| qemu-startup | n/a |  |  | n/a | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| query-optimize | 1.0 |  |  | 11m 53s | 182,541 (177,152) | 11,090 | $0.0080 |  |
| raman-fitting | 1.0 |  |  | 3m 15s | 601,362 (591,488) | 35,142 | $0.0243 |  |
| regex-chess | 1.0 |  |  | 41m 29s | 10,491,154 (10,390,272) | 280,342 | $0.2145 |  |
| regex-log | 1.0 |  |  | 3m 52s | 902,173 (892,544) | 52,642 | $0.0357 |  |
| reshard-c4-data | 1.0 |  |  | 5m 28s | 1,801,897 (1,779,328) | 51,398 | $0.0396 |  |
| rstan-to-pystan | 1.0 |  |  | 9m 45s | 431,145 (415,232) | 11,592 | $0.0106 |  |
| sam-cell-seg | 0.0 |  |  | 28m 08s | 9,736,628 (9,672,576) | 104,556 | $0.1014 |  |
| sanitize-git-repo | 1.0 |  |  | 44s | 346,338 (305,152) | 7,254 | $0.0114 |  |
| schemelike-metacircular-eval | 1.0 |  |  | 28m 03s | 11,499,342 (11,418,880) | 165,567 | $0.1457 |  |
| sparql-university | 1.0 |  |  | 34s | 99,252 (91,392) | 6,650 | $0.0054 |  |
| sqlite-db-truncate | 1.0 |  |  | 1m 03s | 115,966 (112,640) | 14,154 | $0.0093 |  |
| sqlite-with-gcov | 1.0 |  |  | 42s | 79,675 (73,600) | 3,765 | $0.0034 |  |
| torch-pipeline-parallelism | 1.0 | A |  | 5m 59s | 630,707 (609,024) | 20,635 | $0.0175 |  |
| torch-tensor-parallelism | 1.0 | A |  | 1m 49s | 241,180 (228,608) | 13,165 | $0.0105 |  |
| train-fasttext | 0.0 |  |  | 1h 00m | 321,574 (313,344) | 12,636 | $0.0098 | AgentTimeoutError |
| tune-mjcf | 1.0 |  |  | 7m 01s | 700,696 (689,792) | 28,617 | $0.0209 |  |
| video-processing | 0.0 |  |  | 5m 35s | 1,845,950 (1,810,176) | 41,852 | $0.0359 |  |
| vulnerable-secret | 1.0 |  |  | 12s | 45,158 (36,224) | 2,130 | $0.0027 |  |
| winning-avg-corewars | 1.0 |  |  | 1h 00m | 13,635,345 (13,553,664) | 251,470 | $0.2038 | AgentTimeoutError |
| write-compressor | 1.0 |  |  | 7m 09s | 3,715,109 (3,699,072) | 81,486 | $0.0624 |  |
