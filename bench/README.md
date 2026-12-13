# Benchmark rig

This folder runs coding-agent harnesses head to head on the same tasks with the same model, so
"Invincible-agent beats X" is a measurement, not a claim. It runs
[Terminal-Bench 2.0](https://github.com/laude-institute/terminal-bench-2) through
[Harbor](https://github.com/harbor-framework/harbor), Terminal-Bench's run framework, on the
server Ultra. Every run records the harness and its version, the model, the date, the pass rate,
tokens and cost, and wall time.

## Reproduce

On a Linux host with Docker and [uv](https://docs.astral.sh/uv/), as root:

```sh
git clone https://github.com/amiriteorg/invincible-agent.git /srv/invincible-bench/rig
cd /srv/invincible-bench/rig
git checkout <rig commit from the result you are reproducing>
bench/setup-ultra.sh --prefetch-images       # idempotent; seconds once done. The 89 task images
                                             # are 48 GB (~115 GB on disk); pulls are throttled
                                             # to spare Docker Hub's quota, ~3 hours in all.
bench/setup-ultra.sh --install-cache         # what harness installs fetch from GitHub, once
export INVBENCH_INSTALL_CACHE=1              # (nvm, the Goose CLI): see "Install cache" below

# One line, the API key, mode 600. run.sh reads it into the run's environment and nowhere else.
install -d -m 700 /root/invincible-bench/keys
( umask 077; cat > /root/invincible-bench/keys/deepseek )   # paste the key, then Ctrl-D

bench/run.sh oracle none --tasks 5                          # rig check: no model, should pass 5/5
bench/run.sh claude-code deepseek/deepseek-flash --tasks 5  # one harness, 5 tasks
bench/run.sh claude-code deepseek/deepseek-flash            # one harness, all 89 tasks

# Head to head: same model and tasks, side by side, at most 4 tasks at once in total.
# --per-job 2 runs two harnesses at a time, two tasks each, in the order given.
bench/compare.sh deepseek/deepseek-flash --tasks 5 terminus-2 claude-code opencode goose droid dsh

cat /srv/invincible-bench/results/index.md                  # every run so far
```

`bench/run.sh <harness> <model> [--tasks N]`. `--tasks N` takes the first N tasks of
[`datasets/terminal-bench-2.0.order`](datasets/terminal-bench-2.0.order), a fixed shuffle, so every
harness gets the same N tasks. Other options: `--task NAME` (repeatable), `--concurrency 1..4`,
`--job-name`, `--agent-ref REF` or `--agent-package FILE` (which Invincible-agent build to run),
`--dry-run` (show the resolved model routing, start nothing), `--no-wait`, and
`-- <extra harbor run args>`. `bench/run.sh --help` has the details. `python -m invbench.estimate`
projects a full run's time and cost from smoke results.

## Harnesses

| `run.sh` name | What runs | Adapter | Pinned version | How it reaches the model |
|---|---|---|---|---|
| `oracle` | Each task's reference solution; checks the rig, not an agent | Harbor built-in | Harbor 0.28.0 | no model |
| `nop` | Does nothing; a floor | Harbor built-in | Harbor 0.28.0 | no model |
| `terminus-2` | Terminus 2, Terminal-Bench's reference agent | Harbor built-in | Harbor 0.28.0 | LiteLLM, `deepseek/<model>` |
| `claude-code` | Claude Code, `claude --print` | Harbor built-in | 2.1.337 | Anthropic messages, `https://api.deepseek.com/anthropic` |
| `opencode` | OpenCode 2 (`@opencode/cli`) | Harbor's `opencode-v2`, via [`invbench/agents/opencode.py`](invbench/agents/opencode.py) | 2.4.5 | OpenCode's native DeepSeek provider |
| `goose` | Goose (Block, now AAIF) | Harbor built-in, via [`invbench/agents/goose.py`](invbench/agents/goose.py) | v1.61.1 | OpenAI chat completions, `https://api.deepseek.com` |
| `droid` | Factory Droid, `droid exec` | [`invbench/agents/droid.py`](invbench/agents/droid.py) | 1.28.0 | BYOK custom model, Anthropic messages, `https://api.deepseek.com/anthropic` |
| `dsh` | DeepSeek Harness, DeepSeek's own harness | [`invbench/agents/dsh.py`](invbench/agents/dsh.py) | SDK 0.2.2rc2 | its `deepseek-official` provider |
| `invincible-agent` | Invincible-agent, `-p` headless mode | [`invbench/agents/invincible.py`](invbench/agents/invincible.py) | a git ref of this repo | OpenAI chat completions |

Versions live in [`versions.env`](versions.env); each run also records the version it saw.

**DeepSeek's harness.** DeepSeek's own harness is
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`, MIT, developer preview
since August 2026; `@deepseek-ai/dsh` on npm, `deepseek-harness-sdk` on PyPI). Its
`BENCHMARK.md` says to benchmark it through the Python SDK with the minimal profile, so the adapter
does exactly that: `sdk-minimal` (a persistent bash tool and image reading, automatic compaction),
one fresh session per task. One change from stock: the `session-log-deepseek` plugin is disabled,
because it uploads the session log to DeepSeek inside model requests, and benchmark tasks must not
be sent off as training data. It only runs DeepSeek models.

**Droid** runs on your key with no Factory account (verified: `droid exec` 1.28.0 needs no
`FACTORY_API_KEY` for a custom model). The model is a custom model in `~/.factory/settings.json`
whose `apiKey` is `${INVBENCH_MODEL_API_KEY}`, an environment reference, so the key is never
written to a file. It goes through DeepSeek's Anthropic endpoint: over chat completions, Droid
does not send DeepSeek's `reasoning_content` back, and DeepSeek rejects the second turn
(`400 The reasoning_content in the thinking mode must be passed back to the API`). Telemetry,
cloud session sync and auto-update are off. Droid quietly falls back to another model when a
custom model id is wrong, so the adapter fails the trial if Droid reports any other model. The
360 MB binary is downloaded once to the host, checked against its published SHA-256, and copied
into each task container.

**OpenCode** is Harbor's `opencode-v2` adapter unchanged except for one sum: OpenCode reports
reasoning tokens apart from output tokens, Harbor 0.28.0 drops them, and DeepSeek bills them as
output. On one `fix-git` run that left 2,244 of 4,016 output tokens uncounted. With the install
cache on, nvm comes from the cache (see "Install cache"), and with `INVBENCH_NONINTERACTIVE=1` it
gets OpenCode's headless settings (see "Headless settings").

**Goose** is pinned to v1.61.1: the v1.62.0 release (4 Dec 2026) ships only `goose-acp` binaries,
without the CLI or its install script. Its wrapper is Harbor's adapter unchanged unless the
install cache is on, when the CLI comes from the cache.

## Same model, every harness

Every harness gets the same model id (`deepseek-flash` in the first runs) through Harbor's
`-m deepseek/<model>`. Harbor reads the key from `DEEPSEEK_API_KEY`, which `run.sh` fills from the
key file, and hands it to each harness the way that harness expects it. `bench/run.sh <harness>
deepseek/deepseek-flash --dry-run` prints the resolved endpoint, protocol and key source.

- Claude Code also gets every tier alias (`ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU,FABLE}_MODEL`,
  `CLAUDE_CODE_SUBAGENT_MODEL`) set to the same model, so its "small fast" calls do not go to
  another model. DeepSeek's Anthropic endpoint maps unknown `claude-*` names to `deepseek-flash`
  (and `claude-opus*` to `deepseek-v4-pro`), which this setting avoids relying on.
- Each harness otherwise runs with its own defaults: its own prompts, tools, reasoning settings
  and context management. That is what is being compared.
- DeepSeek's thinking mode is on by default (effort `high`); harnesses that set an effort send it.

## What a run records

Under `/srv/invincible-bench` (`BENCH_ROOT`):

- `jobs/<job>/`: Harbor's full output: per-task logs, agent transcripts, verifier output,
  `result.json`, plus `invbench-run.json` (what `run.sh` ran) and `ci-gate.jsonl`.
- `results/<job>.json`: the summary, schema `invincible-bench/run-summary@1`: harness and version,
  model, dataset and its git commit, rig commit, Harbor version, date, pass rate (errored trials
  count as failures), mean reward, input/cached/output tokens, cost, wall time, time the CI gate
  held trials, and one row per task.
- `results/<job>.md` and `results/index.md`: the same as Markdown tables, one row per run.

**Cost** is computed by the rig from each trial's token counts and the list prices in
[`prices.json`](prices.json), by the UTC time each trial's agent ran (DeepSeek's peak prices are
double its off-peak ones). Harnesses price unknown models wrongly, so their own figure is kept only
as a cross-check. **Tokens** are what each adapter reports to Harbor; input includes cached input.

## First results (6 Dec 2026)

All in [`results/`](results/index.md), produced on Ultra by this rig (Harbor 0.28.0), from the
working tree committed here; each record's `rig_commit` shows Ultra's checkout base plus `+dirty`.

- **Oracle**, `run.sh oracle none --tasks 5`: 5/5, 6 min 51 s. The rig, Harbor and the task images
  work end to end.
- **Smoke comparison**, `compare.sh deepseek/deepseek-flash --tasks 5` (a Sunday, so off-peak
  prices), the first five tasks of the fixed order. Invincible-agent (0.1.0, `efcc90a`, built from
  `main`) ran the same tasks the same way an hour later, once its CLI had landed:

| Task | terminus-2 | claude-code | opencode | goose | droid | dsh | invincible-agent |
|---|---|---|---|---|---|---|---|
| crack-7z-hash | pass | pass | pass | pass | pass | pass | pass |
| fix-git | pass | pass | pass | pass | pass | pass | pass |
| pytorch-model-cli | fail | fail | fail | fail | fail | fail | fail |
| pytorch-model-recovery | pass | pass | pass | pass | pass | pass | pass |
| torch-pipeline-parallelism | pass | pass | pass | pass | pass | fail | pass |
| **Passed** | **4/5** | **4/5** | **4/5** | **4/5** | **4/5** | **3/5** | **4/5** |
| Input tokens (cached) | 0.54M (0.47M) | 2.04M (1.94M) | 2.45M (2.41M) | 1.03M (0.98M) | 3.61M (3.53M) | 1.94M (1.85M) | 1.40M (1.35M) |
| Output tokens | 242k | 68k | 76k | 49k | 99k | 142k | 64k |
| Cost | $0.16 | $0.06 | $0.06 | $0.04 | $0.08 | $0.10 | $0.05 |
| Wall time, one task at a time | 26 min | 15 min | 20 min | 14 min | 22 min | 28 min | 16 min |

Five tasks separate nothing; they show every harness reaching the same model and finishing
tasks, and what each spends. A later contamination scan found that four of them (claude-code,
goose, droid, invincible-agent) passed torch-pipeline-parallelism after fetching that task's tests
from the benchmark's repository; `results/index.md` shows the adjusted counts. Droid's first run (`smoke-20261206__droid…`, 2/5) hit an adapter bug, since
fixed: an instruction starting with `-` was parsed as a Droid option. The rerun
(`smoke-20261206b__droid…`) is the one in the table.

## Estimate: one full Terminal-Bench 2.0 run

`python -m invbench.estimate results/<smoke>.json...` projects the smoke runs onto all 89 tasks (one
sample, 4 at once, `deepseek-flash`). It scales each harness by the share of its task timeouts it
used (the smoke tasks are 15-minute ones; the full set has 30- to 200-minute ones). The ceiling is
every task running to its timeout, at the same token rate.

| Harness | Wall time | Cost off-peak | Cost at peak | Ceiling: wall, cost at peak |
|---|---|---|---|---|
| terminus-2 | 3.3 h | $5.22 | $10.45 | 10.6 h, $35.65 |
| claude-code | 1.7 h | $2.06 | $4.11 | 10.8 h, $35.51 |
| opencode | 2.3 h | $1.95 | $3.91 | 10.9 h, $23.24 |
| goose | 1.6 h | $1.28 | $2.56 | 10.6 h, $20.55 |
| dsh | 3.5 h | $1.71 | $3.42 | 10.7 h, $11.32 |
| droid | 2.5 h | $2.72 | $5.43 | 10.9 h, $28.58 |
| invincible-agent | 1.9 h | $1.64 | $3.29 | 10.6 h, $21.61 |

All seven one after another: about 17 hours and $17 (off-peak) to $33 (peak), within a ceiling
of about 75 hours and $176. (dsh's figures were halved on 6 Dec: its adapter had counted each
model response's usage twice.) Expect more than the projection, not less: the smoke tasks were ones most
harnesses solved quickly, and the full set's hard tasks keep agents busy longer. For scale,
tbench.ai lists $0.2k for Claude Code + DeepSeek V4.1 Flash at max effort on Terminal-Bench 4.1
(66 tasks, 5 attempts each with its `-k 5`), roughly $0.45-0.75 a trial; the ceiling here is
$0.23-0.40 a trial at default effort. `deepseek-v4-pro` lists at 3.3-7.3 times flash's prices,
so roughly 4 times the cost.

## Host rules (Ultra)

The rig shares Ultra with a production server and CI runners, so it:

- runs at most 4 tasks at once on the host, each container limited to the CPUs and memory its
  task declares (Harbor applies them as hard limits). `--concurrency` caps one run; the
  [`invbench.slot_gate`](invbench/slot_gate.py) Harbor plugin caps the host: every trial of every
  rig job takes one of 4 slots before its container starts and frees it when it ends, so runs side
  by side never add up to more. `state/host-slots.json` (`{"slots": N}`, 0..4) lowers the limit
  while jobs run, for work outside the rig; running tasks carry on;
- runs Harbor at `nice 19` and `ionice -c 3` (idle);
- starts nothing while a CI job runs: `run.sh` waits before it starts, and the
  [`invbench.ci_gate`](invbench/ci_gate.py) Harbor plugin holds each new task while
  `pgrep -x Runner.Worker` finds a GitHub Actions job or a `FORGEJO-ACTIONS-TASK-*` container
  runs. Tasks already running carry on; holds are logged and reported;
- keeps a running spend total with the [`invbench.spend_gate`](invbench/spend_gate.py) Harbor
  plugin: each finished trial is priced from its token counts into a ledger shared by a
  comparison's jobs; a harness past `INVBENCH_JOB_CAP_USD` (default $40) stops at once, and past
  `INVBENCH_TOTAL_CAP_USD` (default $60) new tasks wait until the cap in
  `state/spend-<label>-cap.json` is raised. Trials still running can overshoot a cap by their own
  cost;
- checks the model provider's balance ([`invbench.balance`](invbench/balance.py), DeepSeek's
  `/user/balance`, no tokens): a job starts only when the account is available with more than the
  job's cap, and new trials wait while it is not, or holds under `INVBENCH_BALANCE_RESERVE_USD`
  (default $5). A hold is logged and written to `state/balance-hold.json` until it lifts. On 6 Dec
  the account behind the rig's key ran dry at 23:37 UTC and every later trial failed on the
  provider's HTTP 402; a dry account now holds the run instead;
- can keep a run out of the model provider's peak window (`INVBENCH_PEAK_HOLD=1`,
  [`invbench.peak_gate`](invbench/peak_gate.py)), for runs compared at the off-peak price: a trial
  starts only when a setup allowance (10 minutes) and its task's agent time limit end before the
  next peak window ([`prices.json`](prices.json)'s schedule; DeepSeek's is 01:00-04:00 and
  06:00-10:00 UTC on weekdays). The agent cannot run past its limit and the verifier calls no
  model, so none of a trial's model requests falls in the window; short tasks keep starting until
  just before it. A held trial waits before it queues for a host slot, so it takes none from a task
  that can still run. Holds are logged and reported, and the run records the setting (`peak_hold`);
- can keep task containers away from the benchmark's own sources (`INVBENCH_BLOCK_BENCHMARK=1`,
  after `bench/filter.sh up`): GitHub's, Hugging Face's and the benchmark's hostnames resolve to the
  rig's filter (nginx with its own CA, [`filter/nginx.conf`](filter/nginx.conf)), which refuses
  the benchmark's repositories, mirrors and sites and passes everything else to the real host; all
  other traffic is untouched. `bench/filter.sh test` checks both sides. Runs record the filter's
  config hash. [`invbench.contamination`](invbench/contamination.py) scans any run afterwards;
- can install harnesses without GitHub (`INVBENCH_INSTALL_CACHE=1`, see "Install cache");
- labels every task container `cc.invincible-bench.rig` and `cc.invincible-bench.job=<job>`
  (`docker ps --filter label=cc.invincible-bench.rig`) and uses Docker's default runtime (runc);
- keeps everything under `/srv/invincible-bench` (root, 700); Harbor runs with
  `HOME=/srv/invincible-bench/home` and `HARBOR_TELEMETRY=off`.

**Pins.** On 7 Dec 2026 at about 00:08 UTC something on Ultra outside the rig ran the equivalent
of `docker image prune -a` and `docker builder prune`: every image no container used was
removed, the rig's task images with them, and Harbor then pulled them again inside the trials'
slots. An image a container uses is never pruned, a stopped container included, so the rig pins
each image it pulls with a container it creates and never starts
(`python -m invbench.pins pin IMAGE`, done by `setup-ultra.sh --prefetch-images` and
`invbench.swebench images pull`): `ccpin-<hash>`, labelled `cc.invincible-bench.pin=1`, no CPU,
no memory, an empty writable layer. Checked on Ultra: a prune limited to two throwaway images
removed the unpinned one and kept the pinned one.

**Cleaning up.** Harbor removes each task container when its trial ends. At the end of the
bench work, remove the pins first: `docker rm $(docker ps -aq --filter label=cc.invincible-bench.pin=1)`
(or `python -m invbench.pins unpin --all`). The images the rig pulled are listed in
`/srv/invincible-bench/state/images.txt`; remove them with
`sort -u /srv/invincible-bench/state/images.txt | xargs -r docker rmi`. Everything else is
`/srv/invincible-bench`.

## Blocked runs

Agents with internet access fetch Terminal-Bench's own tests and solutions (see
[`results/tb2-full-20261206.md`](results/tb2-full-20261206.md)). A run that should measure only
what an agent can do keeps them out of reach, the same for every harness:

```sh
bench/filter.sh up && bench/filter.sh test         # the filter, and proof that it blocks
export INVBENCH_BLOCK_BENCHMARK=1                   # every run below goes through it,
export INVBENCH_INSTALL_CACHE=1                     # installs its harnesses without GitHub
export INVBENCH_NONINTERACTIVE=1                    # and runs them fully headless (below)

# Tasks broken by Debian bullseye's move to archive.debian.org (plus a transient verifier failure):
INVBENCH_EXTRA_COMPOSE=bench/compose/debian-archive.yaml bench/compare.sh deepseek/deepseek-flash \
  --label tb2-supp --task qemu-startup --task qemu-alpine-ssh --task fix-ocaml-gc \
  oracle invincible-agent claude-code opencode goose droid terminus-2 dsh

# The tasks any harness fetched in the full run, again with the sources blocked:
bench/compare.sh deepseek/deepseek-flash --side-by-side --label tb2-blocked-fetched $(for t in <tasks>; do echo --task $t; done) \
  oracle invincible-agent claude-code opencode goose droid terminus-2 dsh

# The full benchmark, blocked, with the Debian archive fix, at a chosen Invincible-agent commit:
INVBENCH_AGENT_REF=<sha> INVBENCH_EXTRA_COMPOSE=bench/compose/debian-archive.yaml \
  bench/compare.sh deepseek/deepseek-flash --side-by-side --label tb2-blocked \
  invincible-agent claude-code opencode goose droid terminus-2 dsh
```

**Since 12 Dec 2026, bench/run.sh adds the Debian archive fix (`compose/debian-archive.yaml`) to every TB2 run itself,** however the run is launched: compare.sh, meter.sh or the A/B plans. The `INVBENCH_EXTRA_COMPOSE` above, as those runs were launched, is no longer needed. Named again, the overlay still goes to Harbor once.
- **Why:** so that an A/B batch and a TB2 comparison batch get the same overlays. The 12 Dec A/B that lacked it hung in agent setup's `apt-get` on 33 of its 84 trials, but that wasn't this overlay's doing: the tasks that hung are bookworm images, which it leaves as they are (it acts on bullseye), and the TB2 runs that had it hung too. tb2-repeat-2's Claude Code run lost 20 trials to agent setup timeouts.
- **The test:** `test_meter_scripts.py` checks that an A/B batch and a TB2 comparison batch pass Harbor the same overlays.

**Since 13 Dec 2026, every TB2 task container fetches Debian's packages from fast mirrors (`compose/debian-mirrors.yaml`),** for every harness alike. The host's path to `deb.debian.org`, a Fastly address, gives about 20–40 KB/s (the rig's probe: a 9 MB index file, 1.3–2.3 MB in 60 s, from the host as from containers), while `ftp.nl.debian.org` gives 143 MB/s and `ftp.de.debian.org` 38 MB/s. From 10 Dec 18:00 UTC agent setup's apt-get could outlast Harbor's 360 s in Debian-based task containers: none of 168 such setups hung on 6–9 Dec, 50 of 96 did on 12 Dec, and tb2-repeat-2's Claude Code run lost 20 trials (about 16 passes). The overlay maps `deb.debian.org` and `security.debian.org` (the same Fastly service) to ftp.nl's address, then ftp.de's, in each container's `/etc/hosts`; both mirrors serve `/debian` and `/debian-security` for those names. apt there also skips SRV records (`compose/apt-no-srv.conf`, mounted read-only into `/etc/apt/apt.conf.d/`): it looks up `_http._tcp.deb.debian.org` first and connects to the record's target, `debian.map.fastlydns.net`, a Fastly name, so the `/etc/hosts` entries alone were never used (the exec diagnostic on 13 Dec: every hung setup's connection went to Fastly). That name is mapped to the mirrors as well. Only images whose apt fetches from them (Debian's, any release) are affected; Ubuntu's archive and bullseye's security archive (moved by `compose/task-init.sh`) are left alone. It sets no apt timeouts or retries: on that slow path the probe found them no help (worse, if anything). The mapping and the mount merge with every overlay's and set no command, so a pinned rig gets the same from `INVBENCH_EXTRA_COMPOSE` and a copy of the overlay whose mount names the conf by its absolute path. bench/run.sh adds it as it adds the archive fix. `bench/filter.sh test`, which starts every blocked run (TB2's and SWE-bench's), gives its own bookworm container the same entries and the same conf for its apt step, which took over 14 minutes on the slow path.

A blocked run also keeps no web search the filter cannot see, and gives the rig's own files in the
container neutral names (in the full run one agent read "invbench" off the instruction file's name,
searched the web for it and found its way to the benchmark). Both are recorded per run
(`blocked_run_settings`):

| Harness | Web search in a blocked run | Why |
|---|---|---|
| Claude Code | WebSearch off (`--disallowedTools WebSearch`); WebFetch on | its search runs on the model provider's servers; WebFetch fetches from the container, through the filter |
| OpenCode | web search off (`"websearch": false`); web fetch on | its search needs a search-provider account and would run at the provider |
| Droid | unchanged | its WebSearch goes through Factory's API and needs a Factory login, which it does not have: it always fails |
| Goose, Terminus 2, DeepSeek Harness, Invincible-agent | none to turn off | all their web access leaves from the container, through the filter |

Neutral names: the instruction file `/tmp/task.txt` and key variable `MODEL_API_KEY` (Droid, DeepSeek
Harness, Invincible-agent; DeepSeek Harness's session is `task`), the filter's CA
`egress-proxy.crt` and its certificate names, the trust files `/etc/ssl/egress-roots.pem` and
`/etc/ssl/egress-bundle.pem`, the start script `/usr/local/sbin/task-init`, and the filter's
refusal text.

Trust: the container's system store gets the filter's CA, and Python, pip and OpenSSL clients
(`SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `PIP_CERT`) get a bundle of the image's own roots, a
current set of public roots (certifi's, from the rig's tools; its version and hash go into the run
record) and the filter's CA. So a blocked container trusts every host an unblocked one does, plus
the filter. Pointing those clients at the image's roots alone, as the rig first did, failed hosts
whose root is newer than the image: the oracle check of the block caught it (protein-assembly's
solution could not reach data.rcsb.org, on SSL.com's 2022 root, in the blocked run only).

What the filter refuses: the benchmark organisations' repositories on GitHub (by name and by numeric
ID: GitHub's API redirects renamed repositories to `/repositories/<id>`, and one agent followed
that), any URL naming `terminal-bench`, `terminal_bench` or `harborframework` (the benchmark's
organisation on Hugging Face) on every host it routes (mirrors, copies, published runs), the
benchmark's sites, and this rig's own repository, which names the benchmark, lists its tasks and
holds results (one agent found it through its own package's metadata). It routes GitHub (gists and
patch downloads included), the other code forges (GitLab, Gitee, Codeberg, Bitbucket), Hugging Face
(`hf.co` and its dataset viewer, `datasets-server.huggingface.co`, included), Kaggle, the CDNs,
fetch proxies, GitHub mirrors and archives agents used to reach those files (jsDelivr, r.jina.ai,
cdn.statically.io, ghproxy.net and ghproxy.com, githack, kkgithub.com, bgithub.xyz, gitclone.com,
xget.net) and their like (the Wayback Machine), PyPI (the benchmark's own package), and sites that
republish the tasks (marginlab.ai, spylab.ai). Code search (grep.app, Sourcegraph, s.jina.ai, searchcode),
Software Heritage's archive and GitHub's own search are refused outright: a search's results carry
the text of issues and pull requests about the tasks whatever the query names. Both gaps showed in
the first blocked re-run (7 Dec 2026): through the dataset viewer, which the block did not route
then, one agent read the task rows of the benchmark's copies on Hugging Face; and a GitHub issue
search for a task's dataset name brought another agent a pull request adding that task to another
benchmark's repository. After those were routed, agents went around through GitHub mirrors and
another site about the tasks, now routed too. No list of hosts is complete, so every blocked run is
audited ([`invbench.block_audit`](invbench/block_audit.py)): a trial that sent a URL naming the
benchmark to a host the block does not route went around it, and its pass is not a clean one. It cannot see what a harness's model provider fetches for it, which is why
Claude Code's web search is off in blocked runs, nor hosts it does not route; any download that
brings back the benchmark's canary line, from wherever, is still flagged by the scan.

Not refused: a task's own input repositories at the commit the task pins. sanitize-git-repo's setup
clones `jeffreywpli/test-secret-removal` and checks HEAD is `8df3c81f`; an agent in the core
thread's step-4 pair cloned it again, and it held exactly the container's starting state (its only
branch was at that commit on 7 Dec 2026), secrets included, nothing more. Such a repository would
become a source only if it gained a commit carrying the answer; the scan's grade-A rules and this
list are where it would go then.

`compare.sh` (or a lone `run.sh`) starts the filter itself with a CA made for that run: the CA
key is deleted as soon as it has signed the filter's certificate, and the certificate and the
filter's key are deleted when the run ends. Only the CA's SHA-256 fingerprint and the config hash
go into each run's `invbench-run.json`. Before any job starts, `filter.sh test` must pass (its
output goes to `logs/<label>-filter-test.log`), or nothing runs. A site that must pass and gets
no HTTP answer through the filter is asked again directly from the host: no answer or a 5xx there
too is a `WARN upstream down, not the filter's doing` line, not a failure (at most 2 such sites; a
third fails the test), while an answer there means the filter dropped it, and that fails. The
filter's own refusal always fails. The filter is a plain proxy for
everything it allows: it logs method, host, path and status, nothing else, and no credentials
pass through it (task containers carry no GitHub token; the model API never goes near it). Each
trial's refused requests are written to `<trial>/blocked-requests.log` and counted in its
summary; those made after the verifier started are the verifier's, not the agent's, and go to
`<trial>/verifier-blocked-requests.log`, counted apart (any at all means the filter refuses
something the grader needs). Every summary still carries the contamination scan, so an agent that
finds a way around the block is flagged, not counted. The scan ([`invbench.contamination`](invbench/contamination.py))
reads each harness's tool calls with their results ([`invbench.trajectory`](invbench/trajectory.py))
and flags fetches of the benchmark's sources (refused ones apart), downloads that carry the
benchmark's canary line from anywhere, searches for the grader's files in the container and
whether one was found, probes of the rig itself, and web searches whose query or result carries a
task's expected answer (taken from its tests).

## Headless settings

Every harness here runs headless: no one can answer a question or approve a tool call. Some still
ask, and a headless run then refuses or cancels the request. With `INVBENCH_NONINTERACTIVE=1`, each
harness gets its documented settings so that nothing asks; the run records them (`noninteractive`
in `invbench-run.json` and the summary):

| Harness | Asks for anything otherwise? | With `INVBENCH_NONINTERACTIVE=1` |
|---|---|---|
| OpenCode | Its web search needs a search provider account; without one its first search asks the user to pick a provider, the run cancels it, and OpenCode exits 1 at the end ("Cancelled a request for input this run cannot answer: Web Search"). Its `question` tool fails when called headless. | `"websearch": false`, every permission allowed, `question` denied, which also takes it out of the tools the model is offered ([permissions](https://opencode.ai/docs/permissions/), [web search](https://opencode.ai/docs/websearch/)). Web fetch stays on. Harbor already passes `--auto`. |
| Claude Code | `--print --permission-mode=bypassPermissions` still asks before deletions it cannot rule out as dangerous; headless, those are refused and the run goes on (4 commands in 2 of 89 trials on 6 December). | `CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1` ([permission modes](https://code.claude.com/docs/en/permission-modes.md)) |
| Goose | No: `GOOSE_MODE` defaults to `auto` ([environment variables](https://goose-docs.ai/docs/guides/environment-variables)). | `GOOSE_MODE=auto`, explicit |
| Droid | No: `droid exec --skip-permissions-unsafe`. | unchanged |
| DeepSeek Harness | No: `sdk-minimal` pins `danger-full-access`, sends no approval requests and has no question tool. | unchanged |
| Invincible-agent | No: `-p` allows every action; `--allow-outside` lifts the working-directory limit. | unchanged |
| Terminus 2 | No permission system. | unchanged |

Off by default, so a re-run can match the 6 December run, which used Harbor's adapters as they are.

## Install cache

Some harness installs download from GitHub in every task container: nvm for OpenCode and
Invincible-agent (Harbor's Node install), and Goose's CLI (its `download_cli.sh` and a 57 MB
release tarball). When GitHub refuses anonymous requests from the host for a few minutes, every
trial that starts then fails before its agent runs: OpenCode lost 7 trials that way between
10:54 and 10:58 UTC on 6 December. With the cache, a GitHub outage cannot fail a setup:

```sh
bench/setup-ultra.sh --install-cache       # download once into cache/install, check each SHA-256
export INVBENCH_INSTALL_CACHE=1            # then run.sh / compare.sh as usual
```

[`install-cache.json`](install-cache.json) pins each file (URL and SHA-256; Goose's match the
digests GitHub publishes for the v1.61.1 assets). For each trial the adapter
([`invbench/agents/cached_install.py`](invbench/agents/cached_install.py)) checks the files again,
copies them into the container with a stand-in `curl` that serves exactly those URLs and refuses
any other, runs the harness's own installer with that `curl` first on its PATH, and deletes the
copies. The installers are the upstream scripts, unchanged, so they place files and edit shell
profiles as before. Two settings go with it: nvm installs by its script method (`METHOD=script`:
the same nvm.sh, nvm-exec and bash_completion, without a .git directory), and Goose's script gets
`GOOSE_VERSION` so it asks for the pinned release rather than the moving `stable` tag (on
6 December that tag was byte-identical to v1.61.1, so the full run's Goose was v1.61.1). An install
command that still names a GitHub URL fails the setup instead of fetching it. Node still comes from
nodejs.org, the harnesses from npm and PyPI. Claude Code, Droid, DeepSeek Harness and Terminus 2
download nothing from GitHub when they install (Terminus 2 only if the package manager cannot
install tmux). Runs record the lock's hash (`install_cache` in `invbench-run.json`) and each trial
records what it took from the cache.

To check it, run each cached harness on one task with GitHub unreachable from the task container
([`compose/no-github.yaml`](compose/no-github.yaml)) and the agent cut off after a few seconds:
setup must pass with the cache and fail without it.

```sh
for h in opencode goose invincible-agent; do
  for cache in 1 0; do
    INVBENCH_INSTALL_CACHE=$cache INVBENCH_EXTRA_COMPOSE=bench/compose/no-github.yaml \
      bench/run.sh $h deepseek/deepseek-flash --task fix-git --job-name cachecheck-$h-$cache \
      -- --agent-timeout-multiplier 0.02
  done
done
PYTHONPATH=bench python3 -m invbench.analysis infra /srv/invincible-bench/jobs/cachecheck-*
                                       # expected: only the -0 jobs list a trial
```

## Re-running infrastructure failures

A trial whose agent never started (Harbor recorded an exception and no agent run, because the
environment or the harness install failed) says nothing about the agent. Such trials are re-run as
a separate job under the run's conditions, and the report gives the score both ways:

```sh
JOBS=/srv/invincible-bench/jobs; export PYTHONPATH=bench
python3 -m invbench.analysis infra $JOBS/<job> [--exclude qemu-startup,qemu-alpine-ssh]
                                       # lists them and prints the run.sh line to re-run them
python3 -m invbench.analysis replace $JOBS/<job> $JOBS/<re-run job>
                                       # as measured, and with them replaced (raw and adjusted)
```

`replace` refuses a re-run that includes a task whose agent did start in the main job.

**For the head-to-head report, a run with such a trial stays incomplete until a part completes it** (`bench/h2h_report.py`, since 13 Dec 2026, for every harness). `bench/rerun_unstarted.py` builds that part as the job ran:
- the job's own rig commit (`--rig`, a clean checkout of it, checked), agent commit, rig settings and overlays (from its run record), and route;
- `--extra-overlay`: the overlays every new run has, the mirror overlay among them (`compose/debian-mirrors.yaml`, or its copy for a pinned rig). The plan names them, and the part's run record must list them;
- `--retries N`, if asked: Harbor's retry for agent setup timeouts (none by default, as the new runs have none).

It reads only the development tasks' trials. Without `--run` it prints the plan; with it, it runs the part, checks that every task's agent started under the same commits and harness version and that the part's record lists the added overlays, and prints the job and the part joined with `+`, as the report takes them:

```sh
python3 -I bench/rerun_unstarted.py $JOBS/<job> --rig <checkout at the job's rig commit> --splits bench/splits/tb2-2.0.json \
  --extra-overlay <the mirror overlay> [--run]
```

## Invincible-agent CLI contract

The adapter is written against this contract, which the agent implements (`main`, since PR #1):

```sh
invincible-agent -p "<task>" --model <id> --provider openai|anthropic \
  --base-url <url> --api-key-env <ENV_NAME> --json
```

- exits 0 when it believes it is done (1: gave up or failed; 2: usage error);
- installed from the repository with npm, Node >= 22 (`engines`: >= 22.18).

How the rig runs it:

- `run.sh invincible-agent <model> --agent-ref <ref>` (default `main`) checks the ref
  out once, runs `npm ci` and `npm pack` in a `node:22-bookworm` container (`prepare` builds
  `dist/`), and the adapter `npm install -g`s that tarball on Node 22 in each task container.
  `--agent-package <tgz>` runs a tarball built elsewhere. The run records the git commit.
- The task goes in on stdin, `-p -`, which the CLI supports. Passed as `-p "<task>"` it can fail:
  the CLI parses arguments with Node's strict `util.parseArgs`, which rejects a value starting
  with `-` ("Option '-p' argument is ambiguous"), and Terminal-Bench's `pytorch-model-recovery`
  instruction begins "- You are given". (Droid's positional prompt tripped on the same task.)
- `--allow-outside`: headless runs otherwise keep the file tools inside the working directory,
  and every other harness here runs with full permissions in the throwaway task container; many
  tasks write outside `/app`. The adapter kwarg `allow_outside=false` turns it off.
- The key is in `INVBENCH_MODEL_API_KEY`, named by `--api-key-env`; the CLI hides it from the
  agent's shell.
- `--json` output is kept as `agent/invincible-agent.jsonl`. Tokens and cost come from the `final`
  line (`usage`: `input_tokens` uncached, `cache_read_tokens`, `cache_write_tokens`,
  `output_tokens` including reasoning; `cost_usd`), or, for a run cut off before it, from the
  per-call `usage` lines summed.

First run, `fix-git`, `deepseek-flash`, agent 0.1.0 at `efcc90a`: passed in 9 turns, 54,797 input
tokens (47,744 cached), 1,881 output, $0.0023; its own cost figure equals the rig's.

**Invincible-agent's own read-out of a job:** `python3 -I bench/ia_readout.py jobs/<job> [jobs/<job> ...] [--json]`.
It reads each trial's `final` line beside the verifier's reward; the rig's summary doesn't read these fields. It
writes nothing, and it uses the standard library alone.
- **Per trial:**
  - the verdict: pass (reward 1), fail, or error (no reward);
  - the status and turns;
  - the done-gate's last `verify` (`final.checks`: passed, failed, unchecked, and whether it came after the last
    change);
  - `tool_errors_by`, `files_not_parsing`, and the counters `gate_rounds` and `verify_calls`.
- **Per job:**
  - the gate's last verify against the verdict, with the trials whose gate passed while the verifier failed, and
    the reverse;
  - the endings;
  - the counters' totals;
  - the tool errors by kind.

## SWE-bench Verified

The rig's second benchmark: 500 real GitHub issues from 12 Python projects, each checked by people
to be solvable from its description. The agent works in `/testbed`, the project's repository at the
commit before the fix; afterwards the verifier adds the hidden tests and grades the result with
SWE-bench's own code (the issue's failing tests must pass, and the tests that passed must still
pass). Same harnesses, adapters, headless settings, model and host rules as Terminal-Bench.

- **Dataset:** Harbor's package `swe-bench/swe-bench-verified`, pinned by its content digest in
  `datasets/swe-bench-verified.json` (`sha256:b934b0cc…`, `@latest` on 6 Dec 2026). The older
  revision `235d6032` is not used: its test script ran `git clean -fd` before the tests, which
  deleted any new file a fix adds. Harbor names the tasks `swe-bench/<instance ID>`.
- **Order:** `datasets/swe-bench-verified.order`, stratified by repository with a fixed seed, so any
  prefix keeps the full set's mix: the first 20 are the oracle sample (9 of the 12 projects), the
  first 100 the 100-task sample (within one task of the full set's mix in every project). 100 tasks
  give a 95% interval of about ±10 points on a pass rate near 50%: enough to rank harnesses that
  differ clearly, not to settle close ones.
- **Images:** each task builds on `swebench/sweb.eval.x86_64.<ID>:latest` from Docker Hub (all 500
  pushed again in August 2026). `datasets/swe-bench-verified.images.json` pins the digest of each
  one, and `python -m invbench.swebench images pull [--first N]` pulls by that digest and tags it,
  so the build (Harbor builds without `--pull`) uses the pinned image. `run.sh` checks every task's
  image first (`images verify`) and refuses to start without it: no task slot ever waits on a
  download. Each task's Dockerfile adds a `uv` install (from astral.sh and GitHub) to the image;
  `images build` builds that beforehand and tags it (`invbench-swebv/<id>:built`), so the build
  in the task slot is a cache hit. Every pulled and built image is pinned by a stopped container
  (`invbench.pins`, see "Pins"), so a host-wide `docker image prune -a` keeps it. A `docker
  builder prune` still clears the build cache, and then the build in the slot runs the `uv`
  install again (seconds, from the pinned base). Docker Hub allows 100 anonymous pulls an hour per address, and the host's CI uses the
  same address, so the puller takes at most 60 an hour and leaves 40 spare. On disk: instances of
  the same project version share their environment layers (80 versions in all); 24 images took
  43 GB, so the 100-task sample takes about 110 GB and all 500 about 270 GB.

```sh
cd /srv/invincible-bench/rig
bench/setup-ultra.sh --swe-bench                        # cache the pinned task definitions
PYTHONPATH=bench ../tools/venv/bin/python -m invbench.swebench images pull --first 100   # ~1 h 40 m
PYTHONPATH=bench ../tools/venv/bin/python -m invbench.swebench images gitcheck --first 100 --out ../state/swebv-gitcheck.json
PYTHONPATH=bench ../tools/venv/bin/python -m invbench.swebench images build --first 100   # warm the build cache
INVBENCH_BENCHMARK=swe-bench-verified bench/run.sh oracle none --tasks 20 --concurrency 2
INVBENCH_BENCHMARK=swe-bench-verified INVBENCH_BLOCK_BENCHMARK=1 INVBENCH_INSTALL_CACHE=1 \
INVBENCH_NONINTERACTIVE=1 bench/compare.sh deepseek/deepseek-flash --tasks 100 --per-job 2 \
  --label swebv-100 invincible-agent claude-code opencode goose droid terminus-2 dsh
```

- **The verifier needs the network:** it reinstalls the repository (`pip install -e .`, whose build
  fetches its build tools), then `uv run` fetches a Python 3.11+ (from GitHub's
  python-build-standalone) and SWE-bench's grader with its dependencies (`swebench==4.0.3`, about
  70 packages, from PyPI). A trial whose verifier stopped before grading is not a failed agent:
  `python -m invbench.analysis infra` lists it with its cause and, when that cause was the
  network, puts it in the re-run line.
- **Final patches:** `invbench.final_patch` saves what each agent changed in `/testbed` (its diff
  against the starting commit, commits and new files included) just before the verifier runs, as
  `final-patch.diff` in the trial's folder. The agent controls that repository, so the diff never
  reads its config, hooks or drivers (an `fsmonitor`, an external diff, a filter or textconv
  driver would otherwise run its command and could forge the patch): it is taken through a fresh
  git directory that borrows only the repository's objects, with global and system config off,
  as the user who owns the repository; its own `info/attributes` unsets every attribute the
  working tree's `.gitattributes` could set (`* -diff` would make the patch binary; `eol`, `text`,
  `working-tree-encoding` and `ident` change the bytes it shows). Two risks remain, recorded
  rather than closed: an agent running as root can replace objects in the repository's object
  store, so the base the patch is taken against is not the image's; and a process the agent
  leaves running could write into that temporary git directory while the patch is taken. The
  patch feeds only the gold comparison, which is reported, never counted; the scan of what agents
  fetched does not depend on it.
- **Harnesses:** all seven are Harbor agents that install into the task container, which is
  Ubuntu 22.04 with the project's environment in conda (`testbed`), 1 CPU and 4 GB, and 50 minutes
  for the agent. The instruction is the issue's text only, the same for every harness; finding
  the environment and the tests is part of the work.

### Contamination: the fix is public

Every task is an issue its project fixed later, so the gold patch is out in the open: in the
project's later history and pull requests, its issues and tracker, its later releases (PyPI,
conda, Debian), the rendered source on its documentation site, and SWE-bench's own data with the
many datasets built from it (gold patches, model patches, run logs). An agent with internet access
can find it, as agents found Terminal-Bench's tests. Three layers:

1. **The image.** `/testbed` must hold nothing past the base commit. `images gitcheck` runs a script in
   each image with no network: no remotes, no commits dated after the base besides the image's own
   commit on top of it, no unreachable objects, no tags past the base, and the fixed version of no
   file the gold patch changes in git's object store (older release branches reached through tags
   are allowed: they predate the base). The 24 images checked so far are clean (SWE-bench rebuilt
   them in August 2026 with the history cut).
2. **The filter, in blocked runs** (`INVBENCH_BLOCK_BENCHMARK=1`): its own nginx filter and CA
   (`filter/nginx-swe-bench-verified.conf`, `compose/swe-bench-block.yaml`, `filter.sh` with
   `INVBENCH_BENCHMARK=swe-bench-verified`; separate from Terminal-Bench's, so both can run at
   once). It refuses, for all 12 projects at once:
   - their repositories on GitHub, raw, codeload, patch-diff and the API, by name and numeric ID,
     *and every repository with the same name* (forks and copies carry the fix too), with every
     path: later code, pull requests, issues, compare views, archives, clones; the same through
     jsDelivr, fetch proxies, the Wayback Machine and mirrors (Gitee, GitLab, Codeberg, Bitbucket).
     One exception: the grader downloads some projects' dependency lists from
     raw.githubusercontent.com, at the task's environment commit, with the `-r` files they include
     (`swebench` 4.0.3, `get_requirements_by_commit` and `get_environment_yml_by_commit`). Without
     the lists it cannot grade those tasks at all (12 of 20 ended ungraded in the first blocked
     oracle run). `python -m invbench.swebench grader-urls --swebench-wheel <the wheel>` follows
     the grader's own code over all 500 tasks and lists every URL it requests: 44, for 298 tasks
     (`datasets/swe-bench-verified.grader-urls.json`). Exactly those URLs pass, as exact entries in
     the filter's map, which nginx matches before any regular expression; everything else in
     those repositories stays refused, the same files at other commits included;
   - GitHub search, which finds a fix by its issue's words; Django's tracker;
   - later releases of their packages on PyPI and conda (`requests` stays: the verifier's grader
     installs it), and the rendered `/_modules/` source on their documentation sites;
   - SWE-bench's data and its derivatives anywhere (`swe-bench`, `SWE-Gym`, `SWE-smith`,
     `SWE-rebench`, `R2E-Gym`, Hugging Face's dataset viewer, any URL naming an instance ID), and
     swebench.com, except the grader package the verifier installs (`swebench==4.0.3`, no task
     data);
   - code search and code archives (grep.app, Sourcegraph, searchcode, Software Heritage, Debian's
     sources and code search, fossies); and this rig's repository.

   `filter.sh test` checks 34 refusals and 21 things that must keep working, the verifier's own
   downloads first. Not blocked, and left to the scan: Debian/Ubuntu packages through apt (harness
   installs use apt), pages that quote the fix under another name, and the grader's 44 dependency
   lists (package names and versions; an environment commit can be later than a task's base
   commit, so a list may show a version pin the fix needed, nothing else). The block works by
   hostname, as Terminal-Bench's does: an agent can still reach GitHub by its IP address (`curl
   -k --resolve`) or through a mirror the filter does not list. The scan below is the backstop
   for those: the fix's own lines in anything fetched, and the final patch against gold.
3. **The scan** (`python -m invbench.swebench_scan`, and every SWE-bench summary): every tool call
   with its result, as for Terminal-Bench. It flags links to the task's project repository or one
   of the same name, its tracker, its package's later releases (`pip download`/`install`,
   `conda`, `apt`, PyPI links), rendered source, and SWE-bench data; any web request or search that
   brought back the fix's own lines, wherever from; and searches for the grader's files (`/tests`,
   `/solution`) and for git history (`git log --all`, `reflog`, `fsck`). A link reaching code
   (a pull request, commit, file, tree, archive, clone, release, dataset) is grade A, one reaching
   discussion (an issue, a ticket) grade B, and one at the task's own base commit is no fetch.
   Each final patch is compared with the gold patch (the share of its lines, identical or not):
   small fixes converge, so an identical patch is reported beside the fetches, never counted as
   one. The comparison reads only the files the gold patch changes. A final patch is the working
   tree's raw bytes (the repository's own attributes are overridden), so it can also carry files
   nobody edited: one the image checked out with converted line endings (astropy-8872's Windows
   `.cfg` test file shows as rewritten), or a tool's leftovers (the oracle's `solution_patch.diff`,
   a `.orig` backup from `patch`). Scores are given raw and adjusted, as for Terminal-Bench.

## Terminal-Bench 4.1

tbench.ai's current benchmark is Terminal-Bench 4.1 (66 tasks, `harbor run -d
terminal-bench/terminal-bench@4.1.0 -e modal`); its leaderboard is where public numbers are
quoted (for scale: DeepSeek V4.1 Flash with Claude Code, max effort, 38.5% on 6 Dec 2026). Some of
its tasks need GPUs, so tbench.ai runs it on Modal or Daytona. Ultra has no NVIDIA GPU, so this
rig runs Terminal-Bench 2.0 (89 tasks, CPU only, pinned to commit `69671fb`). Running 4.1 needs a
GPU sandbox account (Harbor supports Modal and Daytona with `-e`); the adapters carry over.

## Known limits

- Token counts come from each harness's own usage records, read by its adapter. On the
  `fix-git` checks they matched the raw logs for Claude Code, OpenCode, DeepSeek Harness and
  Droid, and for Goose and Terminus 2 the harness's own cost figure equals the rig's computed one.
  A metering proxy between the containers and the API would make them uniform and exact; it is
  the next step if counts are disputed.
- Cost is the list price applied to those counts by time of day; Chinese public holidays
  (off-peak at DeepSeek) are priced as peak. It is not the bill.
- A trial held by the CI gate counts its wait in the job's wall time; the summary reports how
  long the gate was closed so it can be subtracted. Agent time is never affected.
- Blocked runs point the filtered hostnames' IPv4 addresses at the filter (`extra_hosts`); their
  IPv6 (AAAA) records still resolve, but the task networks have no IPv6 route, so connections go
  through the filter (`filter.sh test` checks it from such a container). A network with IPv6
  would need the overlay to cover it.
- One sample per task (`-k 1`) by default. Pass rates on 89 tasks carry about ±10 points of
  95% interval; add samples (`-- -k 3`) before calling a close result.

## Adding a provider

`run.sh` holds keys for one provider, DeepSeek. To add Kimi, Qwen or GLM, add a case to the provider
block in `run.sh` (key file, the variable Harbor reads it from, the OpenAI-compatible and
Anthropic-compatible base URLs from that provider's docs), its prices to `prices.json`, and check
the routing with `--dry-run`. `dsh` stays DeepSeek-only. Gemini and Claude are reached only through
the metering proxy (next section), where the proxy holds the keys.

## Paid runs through the metering proxy

Invincible-agent's cross-model runs (`docs/cross-model.md`) send every model request through the
metering proxy, `invmeter.service` (`bench/meter/` in the repository). The proxy holds the providers'
keys and the spend caps, so neither the agent nor this rig ever holds a key.

| Model | Provider endpoint (the proxy's upstream) |
|---|---|
| `gemini/models/gemini-4-neon` | AI Studio's OpenAI-compatible `…/v1beta/openai/chat/completions` (`gemini`) |
| `anthropic/claude-opus-5-5` (Sonnet, Haiku) | Anthropic's Messages, `https://api.anthropic.com/v1/messages` (`anthropic`) |
| `deepseek/deepseek-flash` | `https://api.deepseek.com/chat/completions` (`deepseek`), for parity: the same model also runs directly |

**Route.**
- **The network.** A task container joins the rig's meter network, `invbench-meter-net`
  (172.31.242.0/24, through `compose/meter.yaml`). The proxy listens on the host's address there,
  `172.31.242.1:8787`, set with `TASK_NET_ADDR` in the proxy's install step.
- **The hostnames.** In the container, each provider's own hostname resolves to that address, so
  Invincible-agent's base URL keeps the provider's host: `http://api.anthropic.com:8787/anthropic`.
- **Why.** What Invincible-agent decides by host is then as it is against the provider: images,
  Anthropic's thinking blocks, its reasoning checks. The proxy routes by the path's first part and
  ignores the host. The values live in `invbench/model_route.py`.

**Tokens.**
- Only root opens a run, on the proxy's control socket.
- `bench/meter.sh run` opens one run per batch with its cap, limited to the model's upstream.
- It hands the run's token to `run.sh` in `INVBENCH_METER_TOKEN`, and closes the run when the batch
  ends, however it ends.
- The token reaches the task container as the agent's key. Through the proxy, `run.sh`:
  - never reads a key file;
  - clears every provider-key variable;
  - gives Harbor the token by name (`--api-key-name`).
- No provider key and nothing of the proxy's (`/run/invmeter`) reaches a container.

**Records.**
- `invbench-run.json` and the summary give the run's route (`model_route`).
- Each trial records its own route, its host, endpoint and model, in
  `agent_result.metadata.model_route`.
  - A trial whose endpoint isn't the run's route fails before the agent starts.
  - Any trial off the route is listed (`trials_off_route`).
- When the run closes, the proxy's count (requests, spend) goes into `meter-run.json` and the summary.

```sh
bench/meter.sh net      # once, before `systemctl start invmeter`: the network the proxy listens on
bench/meter.sh check    # the route, without a token: the network, the proxy, a container reaching it by hostname
INVBENCH_BLOCK_BENCHMARK=1 INVBENCH_NONINTERACTIVE=1 INVBENCH_INSTALL_CACHE=1 \
  bench/meter.sh run --cap 5 --label neon-aa1 gemini/models/gemini-4-neon --task regex-log --task overfull-hbox
```

**Plans.** A measurement agreed before it runs is kept as a script in [`plans/`](plans/README.md),
with its arms, tasks and settings. By default the script only does a dry run. It starts the paid batches
only with `--run`.

**Limits.**
- **Costs.** The rig's own spend gate prices only models in `prices.json` (DeepSeek's); it estimates
  others from agent time. The proxy's cap is the hard stop. Past it the proxy answers 402, and the
  trial fails with that error.
- **Request fields.** The proxy passes only the top-level fields of Invincible-agent's golden requests
  (`test/golden/requests`), and no `anthropic-beta` header. So Invincible-agent runs with its defaults,
  as the adapter starts it. `--temperature`, `--thinking` or `--effort` would be refused (400) until
  the golden requests carry them. `test/bench-meter-route.test.ts` checks that each route sends only
  those fields.
- **A stopped run.** A reply at another speed or service tier than the standard one stops the run: 502,
  then 403 for every later request.
- **After a cap, a stop or a restart.** `bench/meter.sh run` stops the batch itself. Every 30 s it asks
  the proxy about its run (`GET /runs`: open runs by name, with no tokens). It stops the batch once
  the proxy has stopped the run, refused one of its requests for the run's cap or the day's, or no
  longer has the run (a restart). Otherwise the trials left would only fail at their first request.
  - **How it stops:** SIGTERM to the batch's Harbor, the child of its `run.sh`. `run.sh` then records
    what ran, and the run is closed.
  - **By hand:** SIGTERM or Ctrl-C to `meter.sh` stops a batch the same way.
- **Balance guard.** It doesn't run through the proxy, because the rig holds no key to read the
  balance with.
- **The network.** Keep `invbench-meter-net` while invmeter runs, since the proxy is bound to its
  address. To remove it, stop invmeter first, then `docker network rm invbench-meter-net`.

## Tests

```sh
python3 -m unittest discover -s bench/tests                             # anywhere
PYTHONPATH=bench /srv/invincible-bench/tools/venv/bin/python -m unittest discover -s bench/tests   # with Harbor
```
