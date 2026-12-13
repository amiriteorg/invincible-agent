#!/usr/bin/env bash
# Run one coding-agent harness on Terminal-Bench 2.0 or SWE-bench Verified through Harbor, and
# record the result.
#
#   bench/run.sh <harness> <model> [--tasks N] [options] [-- <extra harbor run args>]
#
# Harnesses: oracle nop terminus-2 claude-code opencode goose droid dsh invincible-agent
# Model:     provider/model, e.g. deepseek/deepseek-flash. Use "none" for oracle and nop.
#
# Options:
#   --tasks N          run the first N tasks of the benchmark's order file (default: all of them)
#   --task NAME        run this task; repeatable, replaces --tasks
#   --concurrency C    tasks at once, 1..4 (default and host maximum: 4)
#   --job-name NAME    Harbor job name (default: <UTC time>__<harness>__<model>__<tasks>)
#   --agent-ref REF    invincible-agent only: git ref of amiriteorg/invincible-agent to build
#                      (default: $INVBENCH_AGENT_REF, else main)
#   --agent-package F  invincible-agent only: install this npm tarball instead of building --agent-ref
#   --dry-run          resolve the job and the model routing; start nothing
#   --no-wait          exit 75 instead of waiting while a CI job runs
#   -h, --help         show this help
#
# Records: <BENCH_ROOT>/jobs/<job>/ (Harbor's full output), <BENCH_ROOT>/results/<job>.json and .md,
# and <BENCH_ROOT>/results/index.md (every run). Run as root on the rig host after setup-ultra.sh.
# Environment: BENCH_ROOT (default /srv/invincible-bench), INVBENCH_KEY_DIR (default
# /root/invincible-bench/keys; one file per provider, e.g. keys/deepseek, read only by this script).
# Spend guard (invbench.spend_gate): INVBENCH_SPEND_LEDGER (default state/spend-<job>.jsonl; a
# comparison shares one), INVBENCH_JOB_CAP_USD (default 40: this job stops past it),
# INVBENCH_TOTAL_CAP_USD (default 60: new tasks wait past it) and INVBENCH_SPEND_CAP_FILE (a JSON
# {"total_cap_usd": N} read on every check, which overrides the total cap: raise it to resume).
# Balance guard (invbench.balance; DeepSeek): a job starts only when the account is available with
# more than its cap, and new trials wait while it is not or holds under INVBENCH_BALANCE_RESERVE_USD
# (default 5). A hold is logged and written to state/balance-hold.json until it lifts.
# INVBENCH_EXTRA_COMPOSE: more Compose overlays for the task containers, ':'-separated; each run records
# the ones it used. A TB2 run always has its own, bench/compose/debian-archive.yaml, however it is launched.
# INVBENCH_BLOCK_BENCHMARK=1: keep task containers away from the benchmark's own sources through
# the rig's filter (bench/filter.sh up first); the run records the filter's config hash. Blocked
# runs also take away web searches the filter cannot see (Claude Code's WebSearch, OpenCode's search)
# and give the rig's files in the container neutral names; recorded as blocked_run_settings.
# Host slots (invbench.slot_gate): every run's tasks count against the host's 4, across all rig jobs;
# lower the limit while jobs run with BENCH_ROOT/state/host-slots.json, {"slots": N} (0..4).
# INVBENCH_NONINTERACTIVE=1: every harness in its documented headless settings, so that nothing waits
# for an answer no one can give (opencode: web search off, all permissions allowed, its question
# tool denied; claude-code: removals no longer need approval; goose: GOOSE_MODE=auto). The others
# never ask in the way the rig runs them. Recorded in the run's metadata.
# INVBENCH_BENCHMARK: terminal-bench-2.0 (default; 89 tasks, bench/datasets/registry.json and
# terminal-bench-2.0.order) or swe-bench-verified (500 tasks, pinned by content digest in
# bench/datasets/swe-bench-verified.json, order in swe-bench-verified.order, task images pinned by
# digest in swe-bench-verified.images.json and pulled beforehand with python -m invbench.swebench
# images pull, outside any task slot; this script checks them). SWE-bench runs also save each
# trial's final patch (invbench.final_patch), and blocked SWE-bench runs use their own filter
# (bench/filter.sh, compose/swe-bench-block.yaml).
# INVBENCH_INSTALL_CACHE=1: the installs that download from GitHub in every task container (nvm for
# opencode and invincible-agent, the Goose CLI) take those files from the rig's cache instead
# (bench/setup-ultra.sh --install-cache); the run records the cache lock's hash
# (bench/install-cache.json, invbench/install_cache.py). Other harnesses fetch nothing from GitHub.
# INVBENCH_PEAK_HOLD=1: no trial starts that could run into the model provider's peak window (its
# setup allowance and agent time limit must end before it; invbench.peak_gate); held trials take no
# host slot. For runs compared at the off-peak price. Recorded as peak_hold.
# INVBENCH_METER=1: the model's requests go through the metering proxy (invmeter.service), which holds
# the providers' keys and the spend caps. Run through bench/meter.sh run, which opens a run on the
# proxy and passes only its token, in INVBENCH_METER_TOKEN; this script never reads a key file then.
# Invincible-agent only; gemini/... (AI Studio's OpenAI-compatible endpoint) and anthropic/... (Messages)
# run only this way, deepseek/... either way. Task containers join the meter network
# (compose/meter.yaml) and get the token as their key. Each trial records its host, endpoint and model
# (invbench.model_route).
set -euo pipefail

RIG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$RIG_DIR/.." && pwd)"
BENCH_ROOT="${BENCH_ROOT:-/srv/invincible-bench}"
KEY_DIR="${INVBENCH_KEY_DIR:-/root/invincible-bench/keys}"
VENV="$BENCH_ROOT/tools/venv"
HARBOR="$VENV/bin/harbor"
BENCHMARK=${INVBENCH_BENCHMARK:-terminal-bench-2.0}
case $BENCHMARK in
  terminal-bench-2.0)
    DATASET="terminal-bench@2.0" REGISTRY="$RIG_DIR/datasets/registry.json"
    ORDER_FILE="$RIG_DIR/datasets/terminal-bench-2.0.order" TASK_PREFIX=""
    BLOCK_OVERLAY="$RIG_DIR/compose/benchmark-block.yaml"
    # Every TB2 run's own overlays, however it is launched (compare.sh, meter.sh, the A/B plans): the Debian
    # archive fix, and apt's network settings: Debian's packages from fast mirrors (the host's path to deb.debian.org's
    # Fastly address gives about 16-20 KB/s, so from 10 Dec 2026 agent setup's apt-get outlasted Harbor's 360 s in Debian
    # containers), and a stalled download dropped after 20 s and tried again; for every harness alike.
    BENCH_OVERLAYS=("$RIG_DIR/compose/debian-archive.yaml" "$RIG_DIR/compose/apt-net.yaml")
    FILTER_NAME=invbench-filter FILTER_NET=invbench-filter-net FILTER_STATE=filter ;;
  swe-bench-verified)
    PIN="$RIG_DIR/datasets/swe-bench-verified.json"
    DATASET="$(sed -n 's/^ *"harbor_dataset": "\(.*\)",$/\1/p' "$PIN")@$(sed -n 's/^ *"version": "\(.*\)",$/\1/p' "$PIN")"
    REGISTRY="" ORDER_FILE="$RIG_DIR/datasets/swe-bench-verified.order" TASK_PREFIX="swe-bench/"
    BLOCK_OVERLAY="$RIG_DIR/compose/swe-bench-block.yaml"
    BENCH_OVERLAYS=()
    FILTER_NAME=invbench-filter-swebv FILTER_NET=invbench-filter-swebv-net FILTER_STATE=filter-swebv ;;
  *) printf '[run] error: unknown INVBENCH_BENCHMARK %s (terminal-bench-2.0, swe-bench-verified)\n' "$BENCHMARK" >&2
     exit 2 ;;
esac
export INVBENCH_BENCHMARK=$BENCHMARK    # bench/filter.sh picks this benchmark's filter
LABELS="$RIG_DIR/compose/labels.yaml"
AGENT_REPO_URL="https://github.com/amiriteorg/invincible-agent.git"
MAX_CONCURRENCY=4
CI_POLL_SEC=60
MIN_FREE_GB=50

log() { printf '[run %s] %s\n' "$(date -u +%H:%M:%SZ)" "$*" >&2; }
die() { printf '[run] error: %s\n' "$1" >&2; exit "${2:-2}"; }
usage() { awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "${BASH_SOURCE[0]}"; }

# ------------------------------------------------------------------------------------ arguments
if [[ $# -ge 1 && ( $1 == -h || $1 == --help ) ]]; then usage; exit 0; fi
[[ $# -ge 2 ]] || { usage >&2; exit 2; }
HARNESS=$1 MODEL=$2
shift 2
TASKS="" CONCURRENCY=$MAX_CONCURRENCY JOB_NAME="" AGENT_REF="${INVBENCH_AGENT_REF:-main}" AGENT_PACKAGE="" DRY_RUN=0 WAIT=1
TASK_NAMES=() EXTRA=()
while [[ $# -gt 0 ]]; do
  case $1 in
    --tasks) TASKS=${2:?--tasks needs a value}; shift 2 ;;
    --task) TASK_NAMES+=("${2:?--task needs a value}"); shift 2 ;;
    --concurrency) CONCURRENCY=${2:?--concurrency needs a value}; shift 2 ;;
    --job-name) JOB_NAME=${2:?--job-name needs a value}; shift 2 ;;
    --agent-ref) AGENT_REF=${2:?--agent-ref needs a value}; shift 2 ;;
    --agent-package) AGENT_PACKAGE=${2:?--agent-package needs a value}; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --no-wait) WAIT=0; shift ;;
    -h|--help) usage; exit 0 ;;
    --) shift; EXTRA=("$@"); break ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done
[[ -z $TASKS || $TASKS =~ ^[1-9][0-9]*$ ]] || die "--tasks needs a positive integer"
if ! [[ $CONCURRENCY =~ ^[1-9][0-9]*$ ]] || (( CONCURRENCY > MAX_CONCURRENCY )); then
  die "--concurrency must be 1..$MAX_CONCURRENCY (the host's limit)"
fi

# ------------------------------------------------------------------------------------ harness
# shellcheck source=versions.env
source "$RIG_DIR/versions.env"
NEEDS_MODEL=1 ROUTE=native AGENT="" AGENT_ARGS=()
case $HARNESS in
  oracle)           AGENT=oracle NEEDS_MODEL=0 ;;
  nop)              AGENT=nop NEEDS_MODEL=0 ;;
  terminus-2)       AGENT=terminus-2 ;;
  claude-code)      AGENT=claude-code ROUTE=anthropic
                    AGENT_ARGS+=(--ak "version=$CLAUDE_CODE_VERSION") ;;
  opencode)         AGENT=invbench.agents.opencode:OpenCode   # Harbor's opencode-v2, reasoning counted
                    AGENT_ARGS+=(--ak "version=$OPENCODE_VERSION") ;;
  goose)            AGENT=invbench.agents.goose:Goose ROUTE=openai   # Harbor's goose (+ install cache)
                    AGENT_ARGS+=(--ak "version=$GOOSE_VERSION") ;;
  droid)            # Anthropic route: Droid's chat-completions provider drops DeepSeek's reasoning_content
                    AGENT=invbench.agents.droid:Droid ROUTE=anthropic
                    AGENT_ARGS+=(--ak "version=$DROID_VERSION") ;;
  dsh)              AGENT=invbench.agents.dsh:DeepSeekHarness
                    AGENT_ARGS+=(--ak "version=$DSH_SDK_VERSION") ;;
  invincible-agent) AGENT=invbench.agents.invincible:InvincibleAgent ROUTE=openai ;;
  *) die "unknown harness '$HARNESS' (see --help)" ;;
esac

# Headless settings (INVBENCH_NONINTERACTIVE=1), documented by each harness; see README.
NONINTERACTIVE_RECORD=""
if [[ ${INVBENCH_NONINTERACTIVE:-0} != 1 ]]; then
  unset INVBENCH_NONINTERACTIVE    # only "1" turns it on, and then the run records it
else
  case $HARNESS in
    opencode)    # invbench.agents.opencode reads INVBENCH_NONINTERACTIVE itself
                 NONINTERACTIVE_RECORD="websearch off (needs a provider account), all permissions allowed, question tool denied; Harbor's --auto" ;;
    claude-code) AGENT_ARGS+=(--ae CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1)
                 NONINTERACTIVE_RECORD="Harbor's --print --permission-mode=bypassPermissions, plus CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1 (removals need no approval)" ;;
    goose)       AGENT_ARGS+=(--ae GOOSE_MODE=auto)
                 NONINTERACTIVE_RECORD="GOOSE_MODE=auto (its default, now explicit)" ;;
    droid)       NONINTERACTIVE_RECORD="droid exec --skip-permissions-unsafe (as always)" ;;
    dsh)         NONINTERACTIVE_RECORD="sdk-minimal profile: danger-full-access, no approval requests, no question tool (as always)" ;;
    invincible-agent) NONINTERACTIVE_RECORD="-p headless mode allows every action, --allow-outside (as always)" ;;
    terminus-2)  NONINTERACTIVE_RECORD="no permission system (as always)" ;;
  esac
fi

# Blocked runs: no harness keeps a web search the filter cannot see, and nothing inside the container
# names the rig (in the full run one agent searched the web for the instruction file's name).
BLOCKED_SETTINGS=""
unset INVBENCH_NEUTRAL_NAMES
if [[ ${INVBENCH_BLOCK_BENCHMARK:-0} == 1 ]]; then
  export INVBENCH_NEUTRAL_NAMES=1   # invbench.agents._common: instruction file and key variable
  case $HARNESS in
    claude-code) AGENT_ARGS+=(--ak disallowed_tools=WebSearch)
                 search="WebSearch off: it runs on the model provider's servers, out of the filter's sight; WebFetch on, from the container through the filter" ;;
    opencode)    search="web search off: it needs a search-provider account and would run on the provider's servers; web fetch on, through the filter" ;;
    droid)       search="WebSearch runs through Factory's API, which needs a Factory login it does not have, so it always fails; unchanged" ;;
    goose|terminus-2|dsh|invincible-agent)
                 search="no search tool; all its web access leaves from the container, through the filter" ;;
    *)           search="no agent" ;;
  esac
  case $HARNESS in
    droid|dsh|invincible-agent) names="instruction file /tmp/task.txt, key variable MODEL_API_KEY" ;;
    *)                          names="Harbor's own instruction and key handling, which never named the rig" ;;
  esac
  BLOCKED_SETTINGS="search: $search. Names inside the container: $names; filter CA egress-proxy.crt, public roots egress-roots.pem, trust bundle egress-bundle.pem, start script /usr/local/sbin/task-init"
fi

# ------------------------------------------------------------------------------------ model
# Each provider: where its key lives on the host, the variable Harbor reads it from, and its
# OpenAI-compatible and Anthropic-compatible endpoints. Add Kimi, Qwen, GLM here when needed.
# Through the metering proxy (INVBENCH_METER=1) the route comes from invbench.model_route instead,
# and the key is the proxy run's token.
KEY_FILE="" KEY_ENV="" OPENAI_BASE="" ANTHROPIC_BASE="" METER=0 METER_ROUTE_JSON=""
[[ ${INVBENCH_METER:-0} == 1 ]] && METER=1
if (( NEEDS_MODEL )); then
  [[ $MODEL != none ]] || die "$HARNESS needs a model, e.g. deepseek/deepseek-flash"
  [[ $MODEL == */* ]] || MODEL="${MODEL%%-*}/$MODEL"   # deepseek-flash -> deepseek/deepseek-flash
  [[ $MODEL =~ ^[A-Za-z0-9][A-Za-z0-9._:@+/-]*$ ]] || die "model '$MODEL' has unexpected characters"
  if (( METER )); then
    [[ -x $VENV/bin/python ]] || die "Harbor's Python is not installed in $VENV; run bench/setup-ultra.sh first"
    route=$(PYTHONPATH="$RIG_DIR" "$VENV/bin/python" -I -c '
import sys
sys.path.insert(0, sys.argv[1])
from invbench.model_route import main
sys.exit(main(["shell", "--harness", sys.argv[2], "--model", sys.argv[3]]))' "$RIG_DIR" "$HARNESS" "$MODEL") \
      || die "no route through the metering proxy (see above)"
    eval "$route"   # METER_UPSTREAM, METER_API_FORMAT, METER_BASE_URL, METER_NETWORK, ..., METER_ROUTE_JSON
    case $METER_API_FORMAT in
      openai_chat_completions) ROUTE=openai ;;
      anthropic_messages)      ROUTE=anthropic ;;
    esac
    # Harbor reads the key from this variable alone: the run's token, never a provider's key.
    KEY_ENV=INVBENCH_METER_TOKEN
    ROUTE_ARGS=(--api-format "$METER_API_FORMAT" --base-url "$METER_BASE_URL" --api-key-name "$KEY_ENV")
  else
    case ${MODEL%%/*} in
      deepseek)
        KEY_FILE="$KEY_DIR/deepseek" KEY_ENV=DEEPSEEK_API_KEY
        OPENAI_BASE="https://api.deepseek.com" ANTHROPIC_BASE="https://api.deepseek.com/anthropic" ;;
      gemini|anthropic)
        die "${MODEL%%/*} runs only through the metering proxy: bench/meter.sh run, as root, opens the run and passes its token (INVBENCH_METER=1)" ;;
      *) die "provider '${MODEL%%/*}' is not set up in bench/run.sh yet (README: Adding a provider)" ;;
    esac
    case $ROUTE in
      openai)    ROUTE_ARGS=(--api-format openai_chat_completions --base-url "$OPENAI_BASE") ;;
      anthropic) ROUTE_ARGS=(--api-format anthropic_messages --base-url "$ANTHROPIC_BASE") ;;
      *)         ROUTE_ARGS=() ;;
    esac
  fi
else
  [[ $MODEL == none ]] || log "$HARNESS uses no model; ignoring '$MODEL'"
  (( ! METER )) || log "$HARNESS uses no model; INVBENCH_METER does not apply"
  MODEL=none ROUTE_ARGS=() METER=0
fi

# ------------------------------------------------------------------------------------ tasks
TASK_ARGS=() TASK_LABEL=all
if (( ${#TASK_NAMES[@]} )); then
  for t in "${TASK_NAMES[@]}"; do TASK_ARGS+=(-i "$TASK_PREFIX${t#"$TASK_PREFIX"}"); done
  TASK_LABEL="named${#TASK_NAMES[@]}"
elif [[ -n $TASKS ]]; then
  mapfile -t picked < <(grep -v -e '^#' -e '^[[:space:]]*$' "$ORDER_FILE" | head -n "$TASKS")
  (( ${#picked[@]} == TASKS )) || die "--tasks $TASKS: the order file lists only ${#picked[@]} tasks"
  for t in "${picked[@]}"; do TASK_ARGS+=(-i "$TASK_PREFIX$t"); done
  TASK_NAMES=("${picked[@]}") TASK_LABEL="t$TASKS"
fi
[[ -n $JOB_NAME ]] || JOB_NAME="$(date -u +%Y%m%dT%H%MZ)__${HARNESS}__${MODEL//\//-}__${TASK_LABEL}"
[[ $JOB_NAME =~ ^[A-Za-z0-9._-]+$ ]] || die "job name may use only letters, digits, '.', '_' and '-'"
JOB_DIR="$BENCH_ROOT/jobs/$JOB_NAME"
[[ ! -e $JOB_DIR ]] || die "job $JOB_NAME already exists in $BENCH_ROOT/jobs"
SPEND_LEDGER="${INVBENCH_SPEND_LEDGER:-$BENCH_ROOT/state/spend-$JOB_NAME.jsonl}"
SPEND_CAP_FILE="${INVBENCH_SPEND_CAP_FILE:-$BENCH_ROOT/state/spend-cap.json}"
JOB_CAP_USD="${INVBENCH_JOB_CAP_USD:-40}" TOTAL_CAP_USD="${INVBENCH_TOTAL_CAP_USD:-60}"
BALANCE_RESERVE_USD="${INVBENCH_BALANCE_RESERVE_USD:-5}" BALANCE_POLL_SEC="${INVBENCH_BALANCE_POLL_SEC:-300}"
BALANCE_HOLD="$BENCH_ROOT/state/balance-hold.json"
for cap in "$JOB_CAP_USD" "$TOTAL_CAP_USD"; do
  [[ $cap =~ ^[0-9]+([.][0-9]+)?$ ]] || die "spend caps must be numbers of US dollars, got '$cap'"
done

# ------------------------------------------------------------------------------------ host checks
[[ $(id -u) -eq 0 ]] || die "run as root: the rig lives in $BENCH_ROOT (root-owned)"
[[ -x $HARBOR ]] || die "Harbor is not installed in $VENV; run bench/setup-ultra.sh first"
command -v pgrep >/dev/null || die "pgrep (procps) is required for the CI gate"
free_gb=$(df --output=avail -BG "$BENCH_ROOT" | tail -n 1 | tr -dc '0-9')
(( free_gb >= MIN_FREE_GB )) || die "only ${free_gb}G free under $BENCH_ROOT (need $MIN_FREE_GB)"

ci_busy() {   # prints the reason and succeeds when CI work is running (same check as the plugin)
  "$VENV/bin/python" -I -c '
import sys
sys.path.insert(0, sys.argv[1])
from invbench.ci_gate import ci_busy
reason = ci_busy()
print(reason or "")
sys.exit(0 if reason else 1)' "$RIG_DIR"
}
if (( ! DRY_RUN )); then
  while reason=$(ci_busy); do
    (( WAIT )) || die "CI is running ($reason); not starting" 75
    log "CI is running ($reason); checking again in ${CI_POLL_SEC}s"
    sleep "$CI_POLL_SEC"
  done
fi

# ------------------------------------------------------------------------------------ task images
# SWE-bench: every task image must already be on the host at its pinned digest; pulling is a
# separate step (python -m invbench.swebench images pull), so no task slot ever waits on a download.
if [[ $BENCHMARK == swe-bench-verified ]] && (( ! DRY_RUN )); then
  image_args=()
  if (( ${#TASK_NAMES[@]} )); then
    for t in "${TASK_NAMES[@]}"; do image_args+=(--task "${t#"$TASK_PREFIX"}"); done
  fi
  PYTHONPATH="$RIG_DIR" "$VENV/bin/python" -m invbench.swebench images verify "${image_args[@]}" >&2 \
    || die "task images missing or not at their pinned digests; pull them first, outside any task slot: PYTHONPATH=$RIG_DIR $VENV/bin/python -m invbench.swebench images pull ${image_args[*]}"
fi

# ------------------------------------------------------------------------------------ invincible-agent build
# Builds an npm tarball of the requested ref once per commit, in a throwaway node:22 container
# (no Node on the host); the adapter installs that tarball in each task container.
build_invincible_agent() {
  local src="$BENCH_ROOT/src/invincible-agent" out sha
  if [[ ! -d $src/.git ]]; then git clone --quiet "$AGENT_REPO_URL" "$src"; fi
  git -C "$src" fetch --quiet --prune origin '+refs/heads/*:refs/remotes/origin/*'
  sha=$(git -C "$src" rev-parse --verify --quiet "origin/$AGENT_REF^{commit}" \
        || git -C "$src" rev-parse --verify --quiet "$AGENT_REF^{commit}") \
    || die "invincible-agent: ref '$AGENT_REF' not found in $AGENT_REPO_URL"
  git -C "$src" -c advice.detachedHead=false checkout --quiet --detach "$sha"
  if [[ ! -f $src/package.json ]]; then
    die "invincible-agent is not buildable at $AGENT_REF ($sha): no package.json yet. The adapter is ready (bench/invbench/agents/invincible.py); rerun once the CLI lands." 3
  fi
  out="$BENCH_ROOT/cache/invincible-agent/$sha"
  if ! compgen -G "$out/*.tgz" >/dev/null; then
    install -d -m 0700 "$out"
    log "building invincible-agent $sha with npm in node:22-bookworm"
    nice -n 19 ionice -c 3 docker run --rm --label "cc.invincible-bench.rig=amiriteorg/invincible-agent bench" \
      --cpus 4 --memory 6g --cpu-shares 64 --blkio-weight 10 \
      -v "$src:/src:ro" -v "$out:/out" node:22-bookworm bash -euo pipefail -c '
        mkdir -p /build && cp -a /src/. /build/ && rm -rf /build/.git && cd /build
        if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi
        npm pack --pack-destination /out' >&2
  fi
  PACKAGE=$(compgen -G "$out/*.tgz" | head -n 1)
  grep -qxF node:22-bookworm "$BENCH_ROOT/state/images.txt" 2>/dev/null \
    || echo node:22-bookworm >>"$BENCH_ROOT/state/images.txt"
  AGENT_ARGS+=(--ak "package=$PACKAGE" --ak "source_commit=$sha")
  AGENT_COMMIT=$sha
}
AGENT_COMMIT=""
if [[ $HARNESS == invincible-agent ]] && (( ! DRY_RUN )); then
  if [[ -n $AGENT_PACKAGE ]]; then
    [[ -f $AGENT_PACKAGE ]] || die "--agent-package: no such file: $AGENT_PACKAGE"
    AGENT_PACKAGE=$(realpath "$AGENT_PACKAGE")
    AGENT_ARGS+=(--ak "package=$AGENT_PACKAGE")
    AGENT_COMMIT="package:$(sha256sum "$AGENT_PACKAGE" | cut -c1-16)"
  else
    build_invincible_agent
  fi
fi

# ------------------------------------------------------------------------------------ key
# The key goes from its file into this process's environment, and from there Harbor passes it to
# the agent. It is never printed, never on a command line, never written outside the key folder.
# Through the metering proxy there is no key here at all: the run's token comes from bench/meter.sh
# in INVBENCH_METER_TOKEN, and every provider-key variable is cleared, so none can reach Harbor or
# a container.
if (( NEEDS_MODEL )) && (( METER )); then
  unset DEEPSEEK_API_KEY GEMINI_API_KEY GOOGLE_API_KEY GOOGLE_GENERATIVE_AI_API_KEY ANTHROPIC_API_KEY \
    ANTHROPIC_AUTH_TOKEN OPENAI_API_KEY MODEL_API_KEY INVBENCH_MODEL_API_KEY
  if (( DRY_RUN )); then
    export INVBENCH_METER_TOKEN="${INVBENCH_METER_TOKEN:-dry-run-placeholder}"
  else
    [[ -n ${INVBENCH_METER_TOKEN:-} ]] \
      || die "INVBENCH_METER=1 needs the open run's token in INVBENCH_METER_TOKEN: run through bench/meter.sh run"
    export INVBENCH_METER_TOKEN
  fi
elif (( NEEDS_MODEL )) && (( ! DRY_RUN )); then
  [[ -r $KEY_FILE ]] || die "no key for ${MODEL%%/*}: $KEY_FILE is missing or unreadable"
  IFS= read -r key_value <"$KEY_FILE" || true
  key_value=${key_value//[[:space:]]/}            # a stray CR or space would break auth
  [[ -n $key_value ]] || die "$KEY_FILE is empty"
  printf -v "${KEY_ENV?}" '%s' "$key_value"
  export "${KEY_ENV?}"
  unset key_value
elif (( NEEDS_MODEL )); then
  export "${KEY_ENV}=dry-run-placeholder"
fi

# ------------------------------------------------------------------------------------ run
export HOME="$BENCH_ROOT/home"          # Harbor's cache and config stay inside the rig
export DOCKER_CONFIG="${DOCKER_CONFIG:-/root/.docker}"
export HARBOR_TELEMETRY=off
export PYTHONPATH="$RIG_DIR${PYTHONPATH:+:$PYTHONPATH}"
export INVBENCH_JOB="$JOB_NAME"         # read by compose/labels.yaml
export INVBENCH_RIG_DIR="$RIG_DIR"      # read by the opt-in overlays
BLOCK_RECORD=""
if [[ ${INVBENCH_BLOCK_BENCHMARK:-0} == 1 ]] && (( ! DRY_RUN )); then
  if [[ ${INVBENCH_FILTER_OWNED:-0} != 1 ]]; then
    # A blocked run on its own makes its own filter (a fresh CA), proves it, and removes it
    # (keys included) when it ends. Under compare.sh the comparison does this once for all jobs.
    "$RIG_DIR/filter.sh" up >&2 || die "could not start the filter"
    trap '"$RIG_DIR/filter.sh" down >&2' EXIT
    install -d -m 0700 "$BENCH_ROOT/logs"
    "$RIG_DIR/filter.sh" test >"$BENCH_ROOT/logs/$JOB_NAME-filter-test.log" 2>&1 \
      || die "the filter failed its tests (logs/$JOB_NAME-filter-test.log); not running"
    export INVBENCH_FILTER_OWNED=1
  fi
  [[ $(docker inspect -f '{{.State.Running}}' "$FILTER_NAME" 2>/dev/null) == true ]] \
    || die "INVBENCH_BLOCK_BENCHMARK=1 but the filter ($FILTER_NAME) is not running"
  export INVBENCH_FILTER_CA="$BENCH_ROOT/state/$FILTER_STATE/ca.crt"
  export INVBENCH_FILTER_ROOTS="$BENCH_ROOT/state/$FILTER_STATE/roots.pem"   # the block overlays
  [[ -s $INVBENCH_FILTER_ROOTS ]] || die "no public roots for the task containers ($INVBENCH_FILTER_ROOTS): restart the filter"
  label() { docker inspect -f "{{index .Config.Labels \"$1\"}}" "$FILTER_NAME"; }
  BLOCK_RECORD="filter-config=$(label cc.invincible-bench.filter-config) ca-sha256=$(label cc.invincible-bench.filter-ca-sha256) roots=$(label cc.invincible-bench.filter-roots) image=$(docker inspect -f '{{.Config.Image}}' "$FILTER_NAME")"
  log "benchmark sources blocked through the filter ($BLOCK_RECORD)"
fi

CACHE_RECORD=""
unset INVBENCH_INSTALL_CACHE_DIR   # only this block turns the adapters' cache on, and records it
if [[ ${INVBENCH_INSTALL_CACHE:-0} == 1 && ! $HARNESS =~ ^(opencode|goose|invincible-agent)$ ]]; then
  log "$HARNESS's install downloads nothing from GitHub; the install cache does not apply"
elif [[ ${INVBENCH_INSTALL_CACHE:-0} == 1 ]] && (( ! DRY_RUN )); then
  cache_dir="$BENCH_ROOT/cache/install"
  PYTHONPATH="$RIG_DIR" "$VENV/bin/python" -m invbench.install_cache verify --dir "$cache_dir" >&2 \
    || die "the install cache is missing or changed; run bench/setup-ultra.sh --install-cache"
  export INVBENCH_INSTALL_CACHE_DIR="$cache_dir"   # read by invbench.agents.cached_install
  CACHE_RECORD="lock=$(PYTHONPATH="$RIG_DIR" "$VENV/bin/python" -m invbench.install_cache hash) dir=$cache_dir"
  log "harness installs take their GitHub downloads from the install cache ($CACHE_RECORD)"
fi

unset INVBENCH_MODEL_ROUTE   # only this block sets it: the adapter's record of each trial's route
if (( METER )) && (( ! DRY_RUN )); then
  # The task containers reach the proxy on the meter network, at the host's address there
  # (compose/meter.yaml). Check both before any trial starts: the network as bench/meter.sh net makes
  # it, and the proxy's own answer to a request with no route (a 404, before any token is looked at).
  net=$(docker network inspect -f '{{range .IPAM.Config}}{{.Subnet}} {{.Gateway}}{{end}}' "$METER_NETWORK" 2>/dev/null) \
    || die "no $METER_NETWORK network: run bench/meter.sh net (before starting invmeter)"
  [[ $net == "$METER_SUBNET $METER_ADDRESS" ]] \
    || die "$METER_NETWORK is '$net', not '$METER_SUBNET $METER_ADDRESS': see bench/meter.sh net"
  reply=$(curl -s --max-time 10 "http://$METER_ADDRESS:$METER_PORT/" 2>/dev/null || true)
  [[ $reply == *"meter: no such route"* ]] \
    || die "the metering proxy does not answer on $METER_ADDRESS:$METER_PORT (its listen needs that address: TASK_NET_ADDR)"
  export INVBENCH_MODEL_ROUTE="$METER_ROUTE_JSON"   # read by invbench.agents.invincible
  log "model requests go through the metering proxy: upstream $METER_UPSTREAM, $METER_BASE_URL in the container, $METER_ADDRESS:$METER_PORT on the host"
fi

PEAK_RECORD=""
if [[ ${INVBENCH_PEAK_HOLD:-0} == 1 ]] && (( NEEDS_MODEL )); then
  PEAK_RECORD="a trial starts only when its setup allowance (600 s) and agent time limit end before the provider's peak window (invbench.peak_gate)"
  log "peak hold: $PEAK_RECORD"
fi

CMD=("$HARBOR" run -d "$DATASET" -a "$AGENT"
     --n-concurrent "$CONCURRENCY" --jobs-dir "$BENCH_ROOT/jobs" --job-name "$JOB_NAME"
     --plugin invbench.ci_gate:CiGate --pk "invbench.ci_gate:CiGate.poll_sec=$CI_POLL_SEC")
# Before the slot gate: a trial held for the peak window takes no host slot from one that can run.
[[ -z $PEAK_RECORD ]] || CMD+=(--plugin invbench.peak_gate:PeakGate
                               --pk "invbench.peak_gate:PeakGate.tasks_dir=$BENCH_ROOT/home/.cache/harbor/tasks")
CMD+=(--plugin invbench.slot_gate:SlotGate
      --pk "invbench.slot_gate:SlotGate.lock_dir=$BENCH_ROOT/state/slots"
      --pk "invbench.slot_gate:SlotGate.limit_file=$BENCH_ROOT/state/host-slots.json"
      --extra-docker-compose "$LABELS" --yes -q)
[[ -z $REGISTRY ]] || CMD+=(--registry-path "$REGISTRY")
# SWE-bench: keep each trial's final patch (the diff the agent left in /testbed) for the scan.
[[ $BENCHMARK != swe-bench-verified ]] || CMD+=(--plugin invbench.final_patch:FinalPatch)
EXTRA_COMPOSE=()
IFS=: read -r -a EXTRA_COMPOSE <<<"${INVBENCH_EXTRA_COMPOSE:-}"
EXTRA_COMPOSE+=(${BENCH_OVERLAYS[@]+"${BENCH_OVERLAYS[@]}"})
(( ! METER )) || EXTRA_COMPOSE+=("$RIG_DIR/compose/meter.yaml")
if [[ -n $BLOCK_RECORD ]]; then
  EXTRA_COMPOSE+=("$BLOCK_OVERLAY")
  CMD+=(--plugin invbench.block_log:BlockLog     # refused requests, per trial
        --pk "invbench.block_log:BlockLog.filter_name=$FILTER_NAME"
        --pk "invbench.block_log:BlockLog.network=$FILTER_NET")
fi
USED_COMPOSE=()   # what Harbor gets, each file once (TB2's own overlay may also come from a caller)
for overlay in "${EXTRA_COMPOSE[@]}"; do
  [[ -z $overlay ]] && continue
  [[ -f $overlay ]] || die "INVBENCH_EXTRA_COMPOSE: no such file: $overlay"
  path=$(realpath "$overlay") seen=0
  for used in ${USED_COMPOSE[@]+"${USED_COMPOSE[@]}"}; do [[ $used == "$path" ]] && seen=1; done
  (( seen )) && continue
  USED_COMPOSE+=("$path")
  CMD+=(--extra-docker-compose "$path")
done
if (( NEEDS_MODEL )); then
  CMD+=(-m "$MODEL"
        --plugin invbench.spend_gate:SpendGate
        --pk "invbench.spend_gate:SpendGate.ledger=$SPEND_LEDGER"
        --pk "invbench.spend_gate:SpendGate.job_cap_usd=$JOB_CAP_USD"
        --pk "invbench.spend_gate:SpendGate.total_cap_usd=$TOTAL_CAP_USD"
        --pk "invbench.spend_gate:SpendGate.cap_file=$SPEND_CAP_FILE")
  if [[ ${MODEL%%/*} == deepseek ]] && (( ! METER )); then
    # New trials wait while the account is dry (invbench.balance; the 6 Dec 23:37 refusals).
    # Through the proxy the rig holds no key to read the balance with; the proxy's caps hold.
    CMD+=(--pk "invbench.spend_gate:SpendGate.balance_key_env=$KEY_ENV"
          --pk "invbench.spend_gate:SpendGate.balance_reserve_usd=$BALANCE_RESERVE_USD"
          --pk "invbench.spend_gate:SpendGate.balance_hold_file=$BALANCE_HOLD")
  fi
fi
CMD+=("${ROUTE_ARGS[@]}" "${AGENT_ARGS[@]}" "${TASK_ARGS[@]}" "${EXTRA[@]}")
(( DRY_RUN )) && CMD+=(--dry-run)

install -d -m 0700 "$BENCH_ROOT/logs" "$BENCH_ROOT/results" "$BENCH_ROOT/state"
if (( NEEDS_MODEL )) && (( ! DRY_RUN )) && (( ! METER )) && [[ ${MODEL%%/*} == deepseek ]]; then
  # A job starts only on an account that is available with more than the job's cap (no tokens
  # used). Otherwise it holds, says so here and in state/balance-hold.json, and looks again.
  until line=$("$VENV/bin/python" -I "$RIG_DIR/invbench/balance.py" --key-env "$KEY_ENV" --min-usd "$JOB_CAP_USD"); do
    log "HOLD: $line"
    printf '{"job": "%s", "at": "%s", "where": "before the job", "balance": "%s"}\n' "$JOB_NAME" \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${line//\"/}" >"$BALANCE_HOLD"
    sleep "$BALANCE_POLL_SEC"
  done
  log "$line"
  if [[ -f $BALANCE_HOLD ]] && grep -q "\"job\": \"$JOB_NAME\"" "$BALANCE_HOLD"; then rm -f "$BALANCE_HOLD"; fi
fi
LOG="$BENCH_ROOT/logs/$JOB_NAME.log"
log "job $JOB_NAME: $HARNESS on $MODEL, ${TASK_LABEL} tasks, concurrency $CONCURRENCY"
STARTED=$(date -u +%Y-%m-%dT%H:%M:%SZ)
set +e
nice -n 19 ionice -c 3 "${CMD[@]}" 2>&1 | tee "$LOG"
rc=${PIPESTATUS[0]}
set -e
FINISHED=$(date -u +%Y-%m-%dT%H:%M:%SZ)
(( DRY_RUN )) && exit "$rc"
[[ -d $JOB_DIR ]] || die "Harbor exited $rc without creating $JOB_DIR (log: $LOG)" "$((rc ? rc : 1))"

# ------------------------------------------------------------------------------------ record
if (( NEEDS_MODEL )); then
  # Defence in depth: scrub the key from anything the run wrote, and say if it had to.
  "$VENV/bin/python" -I "$RIG_DIR/invbench/redact.py" "$KEY_ENV" "$JOB_DIR" "$LOG"
fi
rig_commit=$(git -C "$REPO_DIR" rev-parse HEAD 2>/dev/null || echo unknown)
git -C "$REPO_DIR" diff --quiet HEAD -- bench 2>/dev/null || rig_commit="$rig_commit+dirty"
"$VENV/bin/python" -I - "$JOB_DIR/invbench-run.json" "$HARNESS" "$AGENT" "$MODEL" "$ROUTE" \
  "$DATASET" "$REGISTRY" "$TASK_LABEL" "$CONCURRENCY" "$("$HARBOR" --version 2>/dev/null | tail -n 1)" \
  "$rig_commit" "$(hostname -s)" "$AGENT_COMMIT" "$STARTED" "$FINISHED" "$rc" \
  "$(IFS=:; echo "${USED_COMPOSE[*]-}")" "$BLOCK_RECORD" "$CACHE_RECORD" "$NONINTERACTIVE_RECORD" \
  "$BLOCKED_SETTINGS" "$BENCHMARK" "$PEAK_RECORD" "$METER_ROUTE_JSON" <<'EOF'
import json, sys
(out, harness, agent, model, route, dataset, registry, tasks, concurrency, harbor_version,
 rig_commit, host, agent_commit, started, finished, rc, extra_compose, block, cache,
 noninteractive, blocked_settings, benchmark, peak_hold, model_route) = sys.argv[1:]
if registry:   # Terminal-Bench: tasks at a commit of its repository (datasets/registry.json)
    with open(registry, encoding="utf-8") as fh:
        dataset_commit = json.load(fh)[0]["tasks"][0]["git_commit_id"]
else:          # a package dataset: its version is the digest of its content
    dataset_commit = dataset.rsplit("@", 1)[-1]
record = {
    "benchmark": benchmark,
    "harness": harness, "harbor_agent": agent, "model": None if model == "none" else model,
    "route": route, "dataset": dataset, "dataset_commit": dataset_commit,
    "tasks_requested": tasks, "concurrency": int(concurrency), "harbor_version": harbor_version,
    "rig_commit": rig_commit, "host": host, "agent_source_commit": agent_commit or None,
    "started_utc": started, "finished_utc": finished, "harbor_exit_code": int(rc),
    "extra_compose": [p for p in extra_compose.split(":") if p],
    "benchmark_block": block or None,
    "install_cache": cache or None,
    "noninteractive": noninteractive or None,
    "blocked_run_settings": blocked_settings or None,
    "peak_hold": peak_hold or None,
    # Through the metering proxy: its upstream, the provider's host and endpoint, the model.
    "model_route": json.loads(model_route) if model_route else None,
}
with open(out, "w", encoding="utf-8") as fh:
    json.dump(record, fh, indent=2)
EOF
PYTHONPATH="$RIG_DIR" "$VENV/bin/python" -m invbench.summarize "$JOB_DIR" --out-dir "$BENCH_ROOT/results"

# Remember which task images the rig has pulled onto this host (removal: README, "Cleaning up").
IMAGES="$BENCH_ROOT/state/images.txt"
touch "$IMAGES"
while read -r image; do
  if docker image inspect "$image" >/dev/null 2>&1 && ! grep -qxF "$image" "$IMAGES"; then
    echo "$image" >>"$IMAGES"
  fi
done < <(grep -rhoE '^docker_image *= *"[^"]+"' "$HOME/.cache/harbor/tasks" | sed -E 's/.*"([^"]+)"/\1/' | sort -u)
exit "$rc"
