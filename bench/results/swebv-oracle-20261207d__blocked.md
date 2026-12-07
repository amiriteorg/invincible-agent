# oracle · no model · swe-bench/swe-bench-verified@sha256:b934b0cc3dc800fe945eaf9f1623329db97ee3133c706d20644524c7759fb341

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-07 | oracle | 1.0.0 | none | 20 | 20/20 (100.0%) | no fetches | 0 | n/a | n/a | n/a | 1h 05m |

- Job `swebv-oracle-20261207d__blocked` (382eee5f-fb63-4e62-865f-5b4d2100ece2), Harbor 0.28.0, agent `oracle`, rig commit `6c4e893dec5490b047aa1d3b3bb346ef47ee9507`, host ultra, concurrency 2.
- Dataset commit `sha256:b934b0cc3dc800fe945eaf9f1623329db97ee3133c706d20644524c7759fb341`. Started 2026-12-07T05:20:12.005516+00:00, finished 2026-12-07T06:25:56.135787+00:00.
- Mean reward 1.0. Agent time: median 0s, total 4s.
- Cost: computed from token counts at list prices (0 trials priced; n/a if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported n/a over 0 trials.
- CI gate: 3 trial starts held, gate closed 4m 10s of the wall time.
- Host slots: 3 trial starts waited for one of the host's 4 task slots, 58m 36s of the wall time.
- The benchmark's sources were blocked (filter-config=960fa1fea1f79641 ca-sha256=F9:22:09:35:CC:85:1E:75:04:3A:23:32:A5:E5:E0:E2:5B:83:58:3C:D2:DE:B3:E7:13:F2:40:00:52:78:F7:D4 roots=certifi-2026.11.20:bb92c6ac31c92f4f image=nginx:1.30.6-alpine). Requests to them refused: 0, in 0 trials.
- Blocked-run settings: search: no agent. Names inside the container: Harbor's own instruction and key handling, which never named the rig; filter CA egress-proxy.crt, public roots egress-roots.pem, trust bundle egress-bundle.pem, start script /usr/local/sbin/task-init.
- Final patches: 20 saved; 20 identical to the gold patch (20 of them with no route to the fix), mean share of the gold patch's lines 1.0. Small fixes converge: an identical patch is reported, not counted.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| swe-bench/astropy__astropy-8872 | 1.0 |  | 0 | 1s | n/a | n/a | n/a |  |
| swe-bench/django__django-11815 | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| swe-bench/django__django-13449 | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| swe-bench/django__django-13786 | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| swe-bench/django__django-14500 | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| swe-bench/django__django-15268 | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| swe-bench/django__django-15499 | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| swe-bench/django__django-15973 | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| swe-bench/django__django-16429 | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| swe-bench/django__django-16801 | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| swe-bench/matplotlib__matplotlib-24627 | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| swe-bench/pydata__xarray-4094 | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| swe-bench/pylint-dev__pylint-6528 | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| swe-bench/pytest-dev__pytest-6197 | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| swe-bench/scikit-learn__scikit-learn-13779 | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| swe-bench/sphinx-doc__sphinx-7757 | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| swe-bench/sphinx-doc__sphinx-8120 | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| swe-bench/sympy__sympy-13551 | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| swe-bench/sympy__sympy-15017 | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
| swe-bench/sympy__sympy-22714 | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
