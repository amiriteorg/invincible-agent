#!/usr/bin/env bash
# Set up (or check) the benchmark rig on Ultra, or any Linux host with Docker. Idempotent: run it
# again after pulling a new rig commit; it only changes what is missing or out of date.
#
#   bench/setup-ultra.sh [--install-cache] [--prefetch-images] [--swe-bench] [--relock]
#
#   --install-cache    download, once, what harness installs would fetch from GitHub in every task
#                      container (nvm, the Goose CLI; bench/install-cache.json) into cache/install,
#                      each file checked against its pinned SHA-256; runs use it with
#                      INVBENCH_INSTALL_CACHE=1
#   --prefetch-images  pull every Terminal-Bench 2.0 task image now (48 GB, ~115 GB on disk), one
#                      every 2 minutes, never while CI runs or Docker Hub's hourly anonymous pull
#                      quota (shared with the host's CI) is low; ~3 hours for all 89. Each image is
#                      pinned by a stopped container so a host-wide image prune keeps it
#   --swe-bench        also cache SWE-bench Verified's task definitions at the pinned version
#                      (bench/datasets/swe-bench-verified.json). Its task images are pulled by
#                      digest with python -m invbench.swebench images pull [--first N] (500 images,
#                      about 350 GB on disk, 60 an hour at most), outside any task slot, and pinned
#   --relock           re-resolve bench/requirements.lock from bench/requirements.in (maintainers)
#
# Everything lives under BENCH_ROOT (default /srv/invincible-bench, root-owned, mode 700):
#   tools/   uv-managed Python 3.13 and the Harbor venv      cache/  uv cache, harness downloads,
#                                                            install/ (the install cache)
#   home/    HOME for Harbor (task cache, config)            jobs/   Harbor job output
#   results/ run summaries (JSON, Markdown, index.md)        logs/   run logs
#   src/     invincible-agent checkout used for its builds   state/  setup state, pulled-image list
# Nothing is written to root's home or to the system Python. Model keys are not touched here.
set -euo pipefail

RIG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BENCH_ROOT="${BENCH_ROOT:-/srv/invincible-bench}"
PYTHON_VERSION=3.13
VENV="$BENCH_ROOT/tools/venv"
DATASET="terminal-bench@2.0"
PREFETCH=0 RELOCK=0 INSTALL_CACHE=0 SWE_BENCH=0

log() { printf '[setup %s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
die() { printf '[setup] error: %s\n' "$*" >&2; exit 1; }

for arg in "$@"; do
  case $arg in
    --prefetch-images) PREFETCH=1 ;;
    --install-cache) INSTALL_CACHE=1 ;;
    --swe-bench) SWE_BENCH=1 ;;
    --relock) RELOCK=1 ;;
    -h|--help) awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) die "unknown option: $arg" ;;
  esac
done

[[ $(id -u) -eq 0 ]] || die "run as root"
for cmd in docker git pgrep ionice nice curl; do
  command -v "$cmd" >/dev/null || die "$cmd is required"
done
docker info >/dev/null 2>&1 || die "the Docker daemon is not reachable"
command -v uv >/dev/null || die "uv is required: https://docs.astral.sh/uv/getting-started/installation/"
log "uv $(uv --version | awk '{print $2}'), docker $(docker version --format '{{.Server.Version}}')"

# Directories --------------------------------------------------------------------------------
install -d -m 0700 -o root -g root "$BENCH_ROOT"
for d in tools cache home jobs results logs src state; do install -d -m 0700 "$BENCH_ROOT/$d"; done

# uv keeps its cache, its Python builds and their links inside the rig.
export UV_CACHE_DIR="$BENCH_ROOT/cache/uv"
export UV_PYTHON_INSTALL_DIR="$BENCH_ROOT/tools/python"
export UV_PYTHON_BIN_DIR="$BENCH_ROOT/tools/bin"
export UV_PYTHON_PREFERENCE=only-managed
export UV_NO_PROGRESS=1
LOWPRI=(nice -n 19 ionice -c 3)

# Python and Harbor ---------------------------------------------------------------------------
if (( RELOCK )); then
  log "re-resolving requirements.lock for Python $PYTHON_VERSION on x86_64 Linux"
  "${LOWPRI[@]}" uv pip compile --quiet --python-version "$PYTHON_VERSION" \
    --python-platform x86_64-unknown-linux-gnu --generate-hashes \
    --output-file "$RIG_DIR/requirements.lock" "$RIG_DIR/requirements.in"
fi
"${LOWPRI[@]}" uv python install --no-bin "$PYTHON_VERSION" >/dev/null
if [[ ! -x $VENV/bin/python ]]; then
  log "creating $VENV"
  "${LOWPRI[@]}" uv venv --quiet --python "$PYTHON_VERSION" "$VENV"
fi
"${LOWPRI[@]}" uv pip sync --quiet --require-hashes --python "$VENV/bin/python" "$RIG_DIR/requirements.lock"
HARBOR_VERSION=$("$VENV/bin/harbor" --version 2>/dev/null | tail -n 1)
log "Harbor $HARBOR_VERSION in $VENV"

# The rig's own package must import inside Harbor's Python.
PYTHONPATH="$RIG_DIR" "$VENV/bin/python" -c '
import invbench.ci_gate, invbench.summarize, invbench.redact, invbench.estimate
import invbench.spend_gate, invbench.block_log, invbench.install_cache, invbench.slot_gate
import invbench.agents.droid, invbench.agents.dsh, invbench.agents.invincible
import invbench.agents.opencode, invbench.agents.goose
import invbench.final_patch, invbench.swebench, invbench.swebench_scan' \
  || die "the rig's Harbor adapters do not import; see the error above"

# Dataset -------------------------------------------------------------------------------------
export HOME="$BENCH_ROOT/home" HARBOR_TELEMETRY=off
log "caching $DATASET task definitions (pinned in bench/datasets/registry.json)"
"${LOWPRI[@]}" "$VENV/bin/harbor" datasets download "$DATASET" --cache \
  --registry-path "$RIG_DIR/datasets/registry.json" >/dev/null
n_tasks=$(find "$HOME/.cache/harbor/tasks" -mindepth 2 -maxdepth 2 -type d | wc -l)
log "$n_tasks task definitions cached under $HOME/.cache/harbor/tasks"
if (( SWE_BENCH )); then
  swe=$(PYTHONPATH="$RIG_DIR" "$VENV/bin/python" -I -c 'import sys; sys.path.insert(0, sys.argv[1]); from invbench.swebench import harbor_dataset; print(harbor_dataset())' "$RIG_DIR")
  log "caching $swe task definitions (pinned in bench/datasets/swe-bench-verified.json)"
  "${LOWPRI[@]}" "$VENV/bin/harbor" datasets download "$swe" --cache >/dev/null
  log "$(find "$HOME/.cache/harbor/tasks/packages/swe-bench" -mindepth 1 -maxdepth 1 -type d | wc -l) SWE-bench Verified tasks cached"
fi

# Install cache (optional) --------------------------------------------------------------------
if (( INSTALL_CACHE )); then
  log "install cache: fetching what harness installs take from GitHub (bench/install-cache.json)"
  PYTHONPATH="$RIG_DIR" "${LOWPRI[@]}" "$VENV/bin/python" -m invbench.install_cache build \
    --dir "$BENCH_ROOT/cache/install" || die "the install cache could not be built"
fi

# Task images (optional) -----------------------------------------------------------------------
# Docker Hub allows 100 anonymous pulls an hour per IP, and the host's CI pulls from the same IP. So
# pulls are spaced out (INVBENCH_PULL_INTERVAL seconds, default 120), wait while CI runs, and wait
# while fewer than INVBENCH_PULL_HEADROOM pulls (default 40) are left in the hour.
hub_pulls_left() {   # remaining anonymous pulls this hour; HEAD requests do not count as pulls
  local token
  token=$(curl -fsS --max-time 20 \
    "https://auth.docker.io/token?service=registry.docker.io&scope=repository:ratelimitpreview/test:pull" \
    | python3 -I -c 'import json, sys; print(json.load(sys.stdin)["token"])') || return 1
  curl -fsSI --max-time 20 -H "Authorization: Bearer $token" \
    https://registry-1.docker.io/v2/ratelimitpreview/test/manifests/latest \
    | tr -d '\r' | awk -F'[ ;]' 'tolower($1) == "ratelimit-remaining:" { print $2 }'
}
if (( PREFETCH )); then
  interval=${INVBENCH_PULL_INTERVAL:-120} headroom=${INVBENCH_PULL_HEADROOM:-40}
  max=${INVBENCH_PREFETCH_MAX:-0}   # stop after this many pulls (0: no limit), for trying it out
  mapfile -t images < <(grep -rhoE '^docker_image *= *"[^"]+"' "$HOME/.cache/harbor/tasks" \
    | sed -E 's/.*"([^"]+)"/\1/' | sort -u)
  missing=()
  for image in "${images[@]}"; do
    docker image inspect "$image" >/dev/null 2>&1 || missing+=("$image")
  done
  log "${#images[@]} task images, ${#missing[@]} to pull (one per ${interval}s, keeping $headroom Hub pulls spare)"
  pulled=0
  for image in "${missing[@]}"; do
    (( max == 0 || pulled < max )) || { log "stopping after $pulled pulls (INVBENCH_PREFETCH_MAX)"; break; }
    while pgrep -x Runner.Worker >/dev/null; do
      log "CI job running; pausing image pulls for 60s"; sleep 60
    done
    while left=$(hub_pulls_left) && [[ $left =~ ^[0-9]+$ ]] && (( left < headroom )); do
      log "only $left Docker Hub pulls left this hour; waiting 5 min"; sleep 300
    done
    "${LOWPRI[@]}" docker pull --quiet "$image" >/dev/null
    grep -qxF "$image" "$BENCH_ROOT/state/images.txt" 2>/dev/null || echo "$image" >>"$BENCH_ROOT/state/images.txt"
    # A stopped container keeps the image through a host-wide `docker image prune -a` (invbench.pins).
    "$VENV/bin/python" -I -c 'import sys; sys.path.insert(0, sys.argv[1]); from invbench.pins import main; sys.exit(main(["pin", sys.argv[2]]))' \
      "$RIG_DIR" "$image" >/dev/null || log "could not pin $image"
    pulled=$((pulled + 1))
    log "pulled $image ($pulled of ${#missing[@]})"
    if (( pulled < ${#missing[@]} )); then sleep "$interval"; fi
  done
fi

log "ready: $BENCH_ROOT (run: bench/run.sh oracle none --tasks 5)"
