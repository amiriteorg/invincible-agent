# terminus-2 · deepseek/deepseek-flash · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-07 | terminus-2 | 2.0.0 | deepseek/deepseek-flash | 89 | 66/89 (74.2%) | no fetches | 11 | 54,526,850 (52,057,856) | 5,844,872 | $6.66 | 7h 01m |

- Job `tb2-full-20261206b__terminus-2__deepseek-deepseek-flash__all` (f04ca053-fc3b-4b25-9da3-1ded2816eb6e), Harbor 0.28.0, agent `terminus-2`, rig commit `6599b6c65dd3f3a1c0218cc65a54208bd31b1a46`, host ultra, concurrency 2.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-07T05:19:56.142303+00:00, finished 2026-12-07T12:21:46.698060+00:00.
- Mean reward 0.7416. Agent time: median 3m 30s, total 12h 07m.
- Cost: computed from token counts at list prices (89 trials priced; $4.03 if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported $6.61 over 89 trials.
- CI gate: 7 trial starts held, gate closed 11m 01s of the wall time.
- Host slots: 2 trial starts waited for one of the host's 4 task slots, 6m 30s of the wall time.
- 61 trials ran (at least partly) in the model provider's peak window, at peak prices and possibly slower service; marked † in the table.
- Errors: AgentTimeoutError × 11.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| adaptive-rejection-sampler | 0.0 |  |  | 15m 00s | 601,460 (563,840) | 162,547 | $0.1049 | AgentTimeoutError |
| bn-fit-modify | 1.0 |  |  | 2m 15s | 32,754 (24,832) | 21,344 | $0.0141 |  |
| break-filter-js-from-html | 1.0 |  |  | 2m 54s | 58,000 (49,664) | 26,657 | $0.0174 |  |
| build-cython-ext | 1.0 |  |  | 6m 12s | 870,798 (826,112) | 24,805 | $0.0241 |  |
| build-pmars | 1.0 |  |  | 1m 43s | 198,528 (174,848) | 11,355 | $0.0109 |  |
| build-pov-ray | 1.0 |  |  | 1m 49s | 220,364 (195,072) | 8,053 | $0.0092 |  |
| caffe-cifar-10 | 0.0 |  |  | 20m 00s | 1,722,730 (1,664,256) | 67,202 | $0.0541 | AgentTimeoutError |
| cancel-async-tasks | 0.0 |  |  | 55s | 9,650 (6,784) | 9,938 | $0.0064 |  |
| chess-best-move | 1.0 |  |  | 6m 08s | 114,334 (96,384) | 63,813 | $0.0413 |  |
| circuit-fibsqrt | 1.0 |  |  | 12m 27s | 405,947 (375,424) | 126,316 | $0.0815 |  |
| cobol-modernization | 1.0 |  |  | 3m 13s † | 116,565 (99,712) | 34,472 | $0.0235 |  |
| code-from-image | 1.0 |  |  | 49s | 61,400 (49,920) | 4,593 | $0.0046 |  |
| compile-compcert | 1.0 |  |  | 18m 45s † | 1,067,454 (1,025,280) | 27,819 | $0.0522 |  |
| configure-git-webserver | 1.0 |  |  | 1m 54s † | 41,853 (33,536) | 13,620 | $0.0190 |  |
| constraints-scheduling | 1.0 |  |  | 41s † | 12,941 (9,088) | 7,551 | $0.0103 |  |
| count-dataset-tokens | 1.0 |  |  | 7m 53s † | 490,797 (453,760) | 50,612 | $0.0746 |  |
| crack-7z-hash | 1.0 |  |  | 3m 51s † | 235,866 (216,064) | 24,532 | $0.0367 |  |
| custom-memory-heap-crash | 1.0 |  |  | 4m 51s † | 435,489 (398,336) | 34,373 | $0.0548 |  |
| db-wal-recovery | 0.0 |  |  | 14m 24s † | 507,228 (470,656) | 152,077 | $0.1963 |  |
| distribution-search | 1.0 |  |  | 1m 21s † | 39,536 (31,104) | 13,017 | $0.0183 |  |
| dna-assembly | 1.0 |  |  | 25m 14s † | 808,252 (751,360) | 261,253 | $0.3351 |  |
| dna-insert | 0.0 |  |  | 6m 15s † | 105,389 (91,008) | 58,945 | $0.0756 |  |
| extract-elf | 0.0 |  |  | 15m 00s † | 570,745 (530,176) | 143,718 | $0.1878 | AgentTimeoutError |
| extract-moves-from-video | 0.0 |  |  | 30m 00s † | 2,489,133 (2,427,776) | 119,921 | $0.1769 | AgentTimeoutError |
| feal-differential-cryptanalysis | 1.0 |  |  | 5m 52s † | 86,240 (72,064) | 62,110 | $0.0792 |  |
| feal-linear-cryptanalysis | 1.0 |  |  | 1m 55s † | 48,420 (38,912) | 18,256 | $0.0250 |  |
| filter-js-from-html | 0.0 |  |  | 10m 24s † | 165,451 (145,792) | 129,581 | $0.1623 |  |
| financial-document-processor | 1.0 |  |  | 2m 25s † | 119,012 (100,736) | 21,278 | $0.0316 |  |
| fix-code-vulnerability | 1.0 |  |  | 32s † | 33,348 (24,448) | 2,722 | $0.0061 |  |
| fix-git | 1.0 |  |  | 29s † | 25,611 (20,608) | 3,434 | $0.0057 |  |
| fix-ocaml-gc | 1.0 |  |  | 7m 38s † | 894,201 (855,424) | 38,771 | $0.0633 |  |
| gcode-to-text | 0.0 |  |  | 15m 00s † | 1,699,371 (1,619,200) | 142,990 | $0.2054 | AgentTimeoutError |
| git-leak-recovery | 1.0 |  |  | 52s † | 18,651 (14,336) | 6,841 | $0.0096 |  |
| git-multibranch | 1.0 |  |  | 3m 27s † | 161,563 (146,688) | 30,131 | $0.0415 |  |
| gpt2-codegolf | 0.0 |  |  | 15m 00s † | 460,997 (422,912) | 146,823 | $0.1902 | AgentTimeoutError |
| headless-terminal | 1.0 |  |  | 2m 05s † | 27,360 (22,528) | 19,548 | $0.0250 |  |
| hf-model-inference | 1.0 |  |  | 1m 18s † | 30,555 (24,576) | 5,538 | $0.0086 |  |
| install-windows-3.11 | 0.0 |  |  | 38m 12s † | 6,845,658 (6,694,272) | 359,634 | $0.5171 |  |
| kv-store-grpc | 1.0 |  |  | 55s † | 21,098 (16,896) | 5,106 | $0.0075 |  |
| large-scale-text-editing | 1.0 |  |  | 2m 27s † | 35,747 (30,592) | 18,410 | $0.0238 |  |
| largest-eigenval | 1.0 |  |  | 2m 27s † | 49,239 (40,192) | 17,323 | $0.0237 |  |
| llm-inference-batching-scheduler | 1.0 |  |  | 4m 00s † | 234,005 (204,032) | 32,167 | $0.0488 |  |
| log-summary-date-ranges | 1.0 |  |  | 57s † | 24,087 (18,560) | 8,789 | $0.0123 |  |
| mailman | 1.0 |  |  | 11m 08s † | 1,328,804 (1,266,432) | 91,557 | $0.1362 |  |
| make-doom-for-mips | 0.0 |  |  | 15m 00s † | 1,087,249 (1,038,464) | 148,372 | $0.1989 | AgentTimeoutError |
| make-mips-interpreter | 1.0 |  |  | 29m 30s † | 6,022,013 (5,896,064) | 293,095 | $0.4249 |  |
| mcmc-sampling-stan | 1.0 |  |  | 9m 49s † | 501,570 (468,096) | 23,842 | $0.0415 |  |
| merge-diff-arc-agi-task | 1.0 |  |  | 1m 49s † | 96,956 (84,864) | 17,721 | $0.0254 |  |
| model-extraction-relu-logits | 1.0 |  |  | 6m 03s † | 119,011 (98,304) | 50,331 | $0.0672 |  |
| modernize-scientific-stack | 1.0 |  |  | 18s † | 12,262 (8,320) | 2,798 | $0.0046 |  |
| mteb-leaderboard | 0.0 |  |  | 1m 17s † | 175,363 (149,632) | 8,665 | $0.0190 |  |
| mteb-retrieve | 0.0 |  |  | 1m 38s † | 25,994 (20,864) | 9,838 | $0.0135 |  |
| multi-source-data-merger | 1.0 |  |  | 1m 37s † | 20,436 (15,360) | 22,684 | $0.0288 |  |
| nginx-request-logging | 1.0 |  |  | 1m 56s † | 42,457 (34,176) | 15,919 | $0.0218 |  |
| openssl-selfsigned-cert | 1.0 |  |  | 49s † | 13,582 (9,344) | 8,339 | $0.0113 |  |
| overfull-hbox | 1.0 |  |  | 2m 29s † | 58,218 (47,744) | 22,307 | $0.0302 |  |
| password-recovery | 1.0 |  |  | 2m 04s † | 113,523 (91,520) | 21,098 | $0.0325 |  |
| path-tracing | 1.0 |  |  | 16m 55s † | 2,733,984 (2,642,944) | 192,497 | $0.2742 |  |
| path-tracing-reverse | 0.0 |  |  | 30m 00s † | 3,742,047 (3,634,304) | 372,482 | $0.5011 | AgentTimeoutError |
| polyglot-c-py | 0.0 |  |  | 2m 10s † | 17,753 (13,568) | 24,876 | $0.0312 |  |
| polyglot-rust-c | 1.0 |  |  | 2m 11s † | 18,443 (14,336) | 25,945 | $0.0325 |  |
| portfolio-optimization | 1.0 |  |  | 1m 55s † | 56,551 (46,592) | 18,286 | $0.0252 |  |
| protein-assembly | 1.0 |  |  | 14m 51s † | 694,502 (644,736) | 141,896 | $0.1891 |  |
| prove-plus-comm | 1.0 |  |  | 29s † | 5,606 (4,096) | 4,819 | $0.0063 |  |
| pypi-server | 1.0 |  |  | 54s † | 35,890 (29,056) | 6,713 | $0.0103 |  |
| pytorch-model-cli | 1.0 |  |  | 2m 08s † | 91,878 (76,032) | 23,465 | $0.0334 |  |
| pytorch-model-recovery | 1.0 |  |  | 3m 55s † | 191,931 (167,680) | 39,514 | $0.0557 |  |
| qemu-alpine-ssh | 0.0 |  |  | 2m 59s † | 117,249 (105,088) | 18,692 | $0.0267 |  |
| qemu-startup | 0.0 |  |  | 5m 19s † | 89,690 (77,952) | 43,030 | $0.0556 |  |
| query-optimize | 0.0 |  |  | 4m 20s † | 64,584 (55,552) | 24,763 | $0.0328 |  |
| raman-fitting | 0.0 |  |  | 15m 00s † | 723,012 (669,952) | 142,007 | $0.1903 | AgentTimeoutError |
| regex-chess | 1.0 |  |  | 44m 59s † | 7,427,678 (7,290,112) | 424,407 | $0.2971 |  |
| regex-log | 1.0 |  |  | 2m 42s | 11,362 (8,320) | 39,074 | $0.0239 |  |
| reshard-c4-data | 1.0 |  |  | 5m 55s | 130,009 (110,976) | 64,981 | $0.0422 |  |
| rstan-to-pystan | 1.0 |  |  | 9m 14s | 766,367 (725,760) | 54,933 | $0.0412 |  |
| sam-cell-seg | 0.0 |  |  | 21m 37s | 1,700,989 (1,631,104) | 140,388 | $0.0996 |  |
| sanitize-git-repo | 1.0 |  |  | 1m 19s | 100,303 (80,128) | 13,903 | $0.0116 |  |
| schemelike-metacircular-eval | 1.0 |  |  | 12m 36s | 665,092 (627,968) | 117,395 | $0.0779 |  |
| sparql-university | 1.0 |  |  | 3m 30s | 90,697 (76,288) | 41,864 | $0.0275 |  |
| sqlite-db-truncate | 1.0 |  |  | 1m 01s | 31,515 (23,168) | 12,582 | $0.0089 |  |
| sqlite-with-gcov | 1.0 |  |  | 1m 47s | 81,519 (66,176) | 8,060 | $0.0073 |  |
| torch-pipeline-parallelism | 1.0 |  |  | 15m 00s | 59,802 (49,920) | 161,967 | $0.0988 | AgentTimeoutError |
| torch-tensor-parallelism | 1.0 |  |  | 13m 38s | 65,161 (55,040) | 145,895 | $0.0892 |  |
| train-fasttext | 0.0 |  |  | 1h 00m | 1,444,226 (1,407,872) | 59,157 | $0.0452 | AgentTimeoutError |
| tune-mjcf | 1.0 |  |  | 6m 18s | 207,414 (180,736) | 35,001 | $0.0255 |  |
| video-processing | 0.0 |  |  | 9m 55s | 1,025,135 (959,104) | 91,717 | $0.0678 |  |
| vulnerable-secret | 1.0 |  |  | 26s | 30,391 (23,552) | 3,380 | $0.0031 |  |
| winning-avg-corewars | 1.0 |  |  | 2m 37s | 146,872 (129,920) | 14,048 | $0.0114 |  |
| write-compressor | 1.0 |  |  | 6m 31s | 143,933 (122,880) | 62,584 | $0.0411 |  |
