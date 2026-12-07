# oracle · no model · swe-bench/swe-bench-verified@sha256:b934b0cc3dc800fe945eaf9f1623329db97ee3133c706d20644524c7759fb341

| Date (UTC) | Harness | Version | Model | Tasks | Pass rate | Adjusted: any fetch / grade A | Errors | Input tok (cached) | Output tok | Cost | Wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-07 | oracle | 1.0.0 | none | 20 | 20/20 (100.0%) | no fetches | 0 | n/a | n/a | n/a | 3m 58s |

- Job `swebv-oracle-20261207c__blocked` (71cfa6a9-4875-48fa-8f87-ab6b19fb3c54), Harbor 0.28.0, agent `oracle`, rig commit `b84f6a419ad1801dce0467b4cf59069e7c8febee`, host ultra, concurrency 2.
- Dataset commit `sha256:b934b0cc3dc800fe945eaf9f1623329db97ee3133c706d20644524c7759fb341`. Started 2026-12-07T01:41:37.502624+00:00, finished 2026-12-07T01:45:35.082111+00:00.
- Mean reward 1.0. Agent time: median 0s, total 3s.
- Cost: computed from token counts at list prices (0 trials priced; n/a if all at off-peak prices, the basis for comparing runs made at different times); the harness itself reported n/a over 0 trials.
- CI gate: 0 trial starts held, gate closed 0s of the wall time.
- The benchmark's sources were blocked (filter-config=960fa1fea1f79641 ca-sha256=12:C5:A6:32:DE:CC:82:D5:04:0B:7D:D0:60:3A:3D:E6:F4:1B:8D:84:68:33:9D:EF:A2:DB:75:EC:E4:4D:04:90 image=nginx:1.30.6-alpine). Requests to them refused: 0, in 0 trials.
- Blocked-run settings: search: no agent. Names inside the container: Harbor's own instruction and key handling, which never named the rig; filter CA egress-proxy.crt, start script /usr/local/sbin/task-init.
- Final patches: 20 saved; 20 identical to the gold patch (20 of them with no route to the fix), mean share of the gold patch's lines 1.0. Small fixes converge: an identical patch is reported, not counted.

## Per task

| Task | Reward | Fetched the benchmark | Refused requests | Agent time | Input tok (cached) | Output tok | Cost | Error |
|---|---|---|---|---|---|---|---|---|
| swe-bench/astropy__astropy-8872 | 1.0 |  | 0 | 0s | n/a | n/a | n/a |  |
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
