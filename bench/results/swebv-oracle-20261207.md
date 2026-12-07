# SWE-bench Verified oracle sample, 7 Dec 2026

The first 20 tasks of the pinned order (`bench/datasets/swe-bench-verified.order`, 9 of the 12
projects), no model. Harbor's oracle applies each task's gold patch, and the verifier grades it.
Each pair ran unblocked and blocked (the SWE-bench filter, `INVBENCH_BLOCK_BENCHMARK=1`) side by
side, 2 slots each, from one rig commit. A blocked run must grade every task the way the unblocked
one does, or its scores mean nothing.

| Pair | Rig commit | Unblocked | Blocked | What it showed |
|---|---|---|---|---|
| 1, 00:43-01:09 UTC | `f17dc47` | 20/20 | 8/20 | The filter refused the dependency lists SWE-bench's grader downloads from raw.githubusercontent.com: Django's `tests/requirements/py3.txt`, matplotlib's and xarray's `environment.yml`, pylint's `requirements_test.txt`. Without them the grader cannot grade, so 12 tasks ended ungraded: all 9 Django tasks, matplotlib-24627, xarray-4094 and pylint-6528. |
| 2, 01:19-01:24 UTC | `d56a9aa` | 20/20 | 20/20 | A pattern rule let those files through, and every task was graded. The grader also downloads the files a list includes (`-r` lines). The filter refused two of pylint's, the grader skipped them silently, and the block log charged both to the trial. |
| 3, 01:41-01:45 UTC | `b84f6a4` | 20/20 | 20/20 | The filter now passes exactly the grader's 44 downloads (`python -m invbench.swebench grader-urls`), and the block log keeps the verifier's refusals apart from the agent's. The live filter test passed 53 of 53, and the filter refused nothing during the trials. |
| 4, 05:20-06:26 UTC | `6c4e893` | 20/20 | 20/20 | Blocked containers trust a bundle of the image's roots, current public roots and the filter's CA (the Terminal-Bench oracle check showed that the image's roots alone fail hosts on newer roots). The live filter test passed 55 of 55, the filter refused nothing during the trials, and no trial had a certificate error. This pair's numbers are the ones that count. Slower than pair 3 because it shared the host's slots with two model jobs. |

- **Final patches:** in all six jobs of pairs 2 to 4, 20 of 20 are identical to the gold patch,
  on the gold patch's files. Pair 1's plugin read the starting commit before the container existed
  and saved none (fixed in `5a538b0`). The patches also carry files nobody edited: the oracle's own
  `solution_patch.diff`, a `.orig` backup from `patch`, and astropy-8872's Windows `.cfg` test file
  (see bench/README.md, "SWE-bench Verified").
- **Records:** the summaries of pairs 3 and 4 are beside this file. Pairs 1 and 2 are on Ultra, with
  their filter access logs (`/srv/invincible-bench/results/`, `/srv/invincible-bench/logs/`).
