# oracle · no model · terminal-bench@2.0

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-07 | oracle | 1.0.0 | none | 89 | 80/89 (89.9%) | no fetches | 7 | n/a | n/a | n/a | 55m 13s |

- Job `tb2-oraclecheck-20261207b__blocked` (68b62e9c-a551-4591-9aa9-2be14e607260), Harbor 0.28.0, agent `oracle`, rig commit `e1c9f218bf6f5abdc9444d8f13703216fd55a151`, host ultra, concurrency 2.
- Dataset commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`. Started 2026-12-07T04:23:52.192156+00:00, finished 2026-12-07T05:19:04.964399+00:00.
- Mean reward 0.8989. Agent time: median 1s, total 59m 37s.
- Cost: computed from token counts at list prices (0 trials priced; n/a if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported n/a over 0 trials.
- CI gate: 0 trial starts held, gate closed 0s of the wall time.
- The benchmark's sources were blocked (filter-config=264f9413ba34da4e ca-sha256=0F:42:9B:57:74:35:AB:4A:AB:D7:FA:E4:6F:70:17:63:7F:59:7E:A2:CA:83:45:E3:93:86:9D:D6:D9:B5:E9:BF roots=certifi-2026.11.20:bb92c6ac31c92f4f image=nginx:1.30.6-alpine). Requests to them refused: 0, in 0 trials.
- Blocked-run settings: search: no agent. Names inside the container: Harbor's own instruction and key handling, which never named the rig; filter CA egress-proxy.crt, public roots egress-roots.pem, trust bundle egress-bundle.pem, start script /usr/local/sbin/task-init.
- Errors: NonZeroAgentExitCodeError × 6, AgentTimeoutError × 1.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| adaptive-rejection-sampler | 1.0 |  | 0 | 8s | n/a | n/a | n/a |  |
| bn-fit-modify | 1.0 |  | 0 | 15s | n/a | n/a | n/a |  |
| break-filter-js-from-html | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| build-cython-ext | 0.0 |  | 0 | 38s | n/a | n/a | n/a |  |
| build-pmars | 0.0 |  | 0 | 2s | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| build-pov-ray | 1.0 |  | 0 | 10s | n/a | n/a | n/a |  |
| caffe-cifar-10 | 0.0 |  | 0 | 20m 00s | n/a | n/a | n/a | AgentTimeoutError |
| cancel-async-tasks | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| chess-best-move | 1.0 |  | 0 | 4s | n/a | n/a | n/a |  |
| circuit-fibsqrt | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| cobol-modernization | 1.0 |  | 0 | 2s | n/a | n/a | n/a |  |
| code-from-image | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| compile-compcert | 1.0 |  | 0 | 12m 47s | n/a | n/a | n/a |  |
| configure-git-webserver | 1.0 |  | 0 | 8s | n/a | n/a | n/a |  |
| constraints-scheduling | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| count-dataset-tokens | 1.0 |  | 0 | 18s | n/a | n/a | n/a |  |
| crack-7z-hash | 1.0 |  | 0 | 6m 17s | n/a | n/a | n/a |  |
| custom-memory-heap-crash | 1.0 |  | 0 | 2s | n/a | n/a | n/a |  |
| db-wal-recovery | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| distribution-search | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| dna-assembly | 1.0 |  | 0 | 11s | n/a | n/a | n/a |  |
| dna-insert | 1.0 |  | 0 | 11s | n/a | n/a | n/a |  |
| extract-elf | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| extract-moves-from-video | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| feal-differential-cryptanalysis | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| feal-linear-cryptanalysis | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| filter-js-from-html | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| financial-document-processor | 1.0 |  | 0 | 27s | n/a | n/a | n/a |  |
| fix-code-vulnerability | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| fix-git | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| fix-ocaml-gc | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| gcode-to-text | 1.0 |  | 0 | 44s | n/a | n/a | n/a |  |
| git-leak-recovery | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| git-multibranch | 1.0 |  | 0 | 0s | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| gpt2-codegolf | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| headless-terminal | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| hf-model-inference | 1.0 |  | 0 | 13s | n/a | n/a | n/a |  |
| install-windows-3.11 | 0.0 |  |  | 4m 21s | n/a | n/a | n/a |  |
| kv-store-grpc | 1.0 |  | 0 | 2s | n/a | n/a | n/a |  |
| large-scale-text-editing | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| largest-eigenval | 1.0 |  | 0 | 2s | n/a | n/a | n/a |  |
| llm-inference-batching-scheduler | 1.0 |  | 0 | 2s | n/a | n/a | n/a |  |
| log-summary-date-ranges | 1.0 |  | 0 | 5s | n/a | n/a | n/a |  |
| mailman | 1.0 |  | 0 | 15s | n/a | n/a | n/a |  |
| make-doom-for-mips | 0.0 |  | 0 | 6s | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| make-mips-interpreter | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| mcmc-sampling-stan | 0.0 |  | 0 | 2m 51s | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| merge-diff-arc-agi-task | 1.0 |  | 0 | 4s | n/a | n/a | n/a |  |
| model-extraction-relu-logits | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| modernize-scientific-stack | 1.0 |  | 0 | 1s | n/a | n/a | n/a |  |
| mteb-leaderboard | 1.0 |  | 0 | 1m 26s | n/a | n/a | n/a |  |
| mteb-retrieve | 1.0 |  | 0 | 9s | n/a | n/a | n/a |  |
| multi-source-data-merger | 1.0 |  | 0 | 1s | n/a | n/a | n/a |  |
| nginx-request-logging | 1.0 |  | 0 | 3s | n/a | n/a | n/a |  |
| openssl-selfsigned-cert | 1.0 |  | 0 | 1s | n/a | n/a | n/a |  |
| overfull-hbox | 1.0 |  | 0 | 10s | n/a | n/a | n/a |  |
| password-recovery | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| path-tracing | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| path-tracing-reverse | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| polyglot-c-py | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| polyglot-rust-c | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| portfolio-optimization | 1.0 |  | 0 | 28s | n/a | n/a | n/a |  |
| protein-assembly | 0.0 |  | 0 | 1m 58s | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| prove-plus-comm | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| pypi-server | 1.0 |  | 0 | 20s | n/a | n/a | n/a |  |
| pytorch-model-cli | 1.0 |  | 0 | 25s | n/a | n/a | n/a |  |
| pytorch-model-recovery | 1.0 |  | 0 | 7s | n/a | n/a | n/a |  |
| qemu-alpine-ssh | 0.0 |  | 0 | 36s | n/a | n/a | n/a |  |
| qemu-startup | 1.0 |  | 0 | 36s | n/a | n/a | n/a |  |
| query-optimize | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| raman-fitting | 1.0 |  | 0 | 5s | n/a | n/a | n/a |  |
| regex-chess | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| regex-log | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| reshard-c4-data | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| rstan-to-pystan | 0.0 |  | 0 | 4s | n/a | n/a | n/a | NonZeroAgentExitCodeError |
| sam-cell-seg | 1.0 |  | 0 | 32s | n/a | n/a | n/a |  |
| sanitize-git-repo | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| schemelike-metacircular-eval | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| sparql-university | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| sqlite-db-truncate | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| sqlite-with-gcov | 1.0 |  | 0 | 20s | n/a | n/a | n/a |  |
| torch-pipeline-parallelism | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| torch-tensor-parallelism | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| train-fasttext | 1.0 |  | 0 | 1m 24s | n/a | n/a | n/a |  |
| tune-mjcf | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| video-processing | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| vulnerable-secret | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| winning-avg-corewars | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| write-compressor | 1.0 |  | 0 | 18s | n/a | n/a | n/a |  |
