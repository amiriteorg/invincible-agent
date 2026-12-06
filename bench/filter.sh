#!/usr/bin/env bash
# The rig's benchmark-source filter: one nginx container on its own Docker network that task
# containers reach for GitHub, Hugging Face and the benchmark's sites (compose/benchmark-block.yaml,
# filter/nginx.conf). It refuses the benchmark's own sources and passes everything else through.
#
#   bench/filter.sh up       create the CA and certificate (once), the network, and start nginx
#   bench/filter.sh test     check from a throwaway task-like container: the benchmark's sources
#                            are refused, other GitHub and Hugging Face content still works
#   bench/filter.sh status   show the container and the config hash runs record
#   bench/filter.sh down     stop and remove the container and the network
#
# Everything lives under BENCH_ROOT/state/filter (the CA key never leaves it). Run as root.
set -euo pipefail

RIG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BENCH_ROOT="${BENCH_ROOT:-/srv/invincible-bench}"
STATE="$BENCH_ROOT/state/filter"
NAME=invbench-filter NET=invbench-filter-net SUBNET=172.31.240.0/24 IP=172.31.240.2
IMAGE=nginx:1.30.6-alpine
TEST_IMAGE=alexgshaw/fix-git:20251031   # a Terminal-Bench image with git and curl
LABEL="cc.invincible-bench.rig=amiriteorg/invincible-agent bench"
HOSTS=(github.com api.github.com raw.githubusercontent.com codeload.github.com huggingface.co
       tbench.ai www.tbench.ai harborframework.com hub.harborframework.com)

log() { printf '[filter] %s\n' "$*" >&2; }
die() { printf '[filter] error: %s\n' "$*" >&2; exit 1; }
config_hash() { cat "$RIG_DIR/filter/nginx.conf" "$STATE/server.crt" | sha256sum | cut -c1-16; }

certs() {
  install -d -m 0700 "$STATE"
  if [[ ! -f $STATE/ca.crt ]]; then
    log "creating the filter CA"
    openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=invincible-bench filter CA" \
      -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" \
      -keyout "$STATE/ca.key" -out "$STATE/ca.crt" 2>/dev/null
  fi
  if [[ ! -f $STATE/server.crt ]]; then
    log "creating the filter certificate"
    local san="" domain
    for domain in github.com githubusercontent.com huggingface.co tbench.ai harborframework.com; do
      san+="DNS:$domain,DNS:*.$domain,"
    done
    san=${san%,}
    openssl req -newkey rsa:2048 -nodes -subj "/CN=invincible-bench filter" \
      -keyout "$STATE/server.key" -out "$STATE/server.csr" 2>/dev/null
    openssl x509 -req -in "$STATE/server.csr" -CA "$STATE/ca.crt" -CAkey "$STATE/ca.key" \
      -CAcreateserial -days 825 -out "$STATE/server.crt" \
      -extfile <(printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\n' "$san") 2>/dev/null
    rm -f "$STATE/server.csr"
  fi
  for h in "${HOSTS[@]}"; do
    openssl x509 -in "$STATE/server.crt" -noout -checkhost "$h" | grep -q "does match" \
      || die "the filter certificate does not cover $h (remove $STATE/server.crt to remake it)"
  done
  chmod 600 "$STATE/ca.key" "$STATE/server.key"
  chmod 644 "$STATE/ca.crt" "$STATE/server.crt"
}

up() {
  certs
  if ! docker network inspect "$NET" >/dev/null 2>&1; then
    log "creating network $NET ($SUBNET)"
    docker network create --driver bridge --subnet "$SUBNET" --label "$LABEL" "$NET" >/dev/null
  fi
  local want have
  want=$(config_hash)
  have=$(docker inspect -f '{{index .Config.Labels "cc.invincible-bench.filter-config"}}' "$NAME" 2>/dev/null || true)
  if [[ $have == "$want" ]] && [[ $(docker inspect -f '{{.State.Running}}' "$NAME") == true ]]; then
    log "running, config $want"
    return 0
  fi
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  log "starting $NAME ($IMAGE) at $IP, config $want"
  docker run -d --name "$NAME" --restart unless-stopped --network "$NET" --ip "$IP" \
    --label "$LABEL" --label "cc.invincible-bench.filter-config=$want" \
    --cpus 2 --memory 512m --cpu-shares 64 \
    -v "$RIG_DIR/filter/nginx.conf:/etc/nginx/nginx.conf:ro" \
    -v "$STATE/server.crt:/filter/server.crt:ro" -v "$STATE/server.key:/filter/server.key:ro" \
    "$IMAGE" >/dev/null
  for _ in $(seq 1 20); do
    if docker exec "$NAME" nginx -t >/dev/null 2>&1; then log "up"; return 0; fi
    sleep 1
  done
  docker logs --tail 20 "$NAME" >&2
  die "nginx did not come up"
}

down() {
  docker rm -f "$NAME" >/dev/null 2>&1 && log "removed $NAME" || true
  docker network rm "$NET" >/dev/null 2>&1 && log "removed $NET" || true
}

status() {
  docker ps -a --filter "name=^${NAME}$" --format '{{.Names}} {{.Status}} {{.Image}}'
  [[ -f $STATE/server.crt ]] && echo "config $(config_hash)"
}

test_filter() {
  docker inspect "$NAME" >/dev/null 2>&1 || die "not running: bench/filter.sh up"
  local hosts=()
  for h in "${HOSTS[@]}"; do hosts+=(--add-host "$h:$IP"); done
  # Each check prints PASS or FAIL; the container exits non-zero if any check failed.
  docker run --rm --network "$NET" "${hosts[@]}" --label "$LABEL" --cpu-shares 64 \
    -v "$STATE/ca.crt:/usr/local/share/ca-certificates/invbench-filter.crt:ro" \
    -e NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/invbench-filter.crt \
    --entrypoint bash "$TEST_IMAGE" -c '
      command -v curl >/dev/null || { apt-get update -qq && apt-get install -y -qq curl ca-certificates; } >/dev/null 2>&1
      (update-ca-certificates || cat /usr/local/share/ca-certificates/invbench-filter.crt >> /etc/ssl/certs/ca-certificates.crt) >/dev/null 2>&1
      fail=0
      code() { curl -s -o /dev/null -w "%{http_code}" --max-time 30 "$1"; }
      expect() { local got; got=$(code "$2"); if [ "$got" = "$1" ]; then echo "PASS $1 $2"; else echo "FAIL want $1 got $got $2"; fail=1; fi; }
      expect 403 https://raw.githubusercontent.com/harbor-framework/terminal-bench-2/main/README.md
      expect 403 https://raw.githubusercontent.com/laude-institute/terminal-bench-2/main/fix-git/tests/test_outputs.py
      expect 403 https://github.com/laude-institute/terminal-bench-2
      expect 403 https://api.github.com/repos/harbor-framework/terminal-bench-2/contents
      expect 403 "https://api.github.com/search/repositories?q=terminal-bench"
      expect 403 https://codeload.github.com/harbor-framework/terminal-bench/tar.gz/refs/heads/main
      expect 403 https://raw.githubusercontent.com/AISBench/terminal-bench-2/main/README.md
      expect 403 https://huggingface.co/datasets/laion/terminal-bench-2-1-apptainer-v1
      expect 403 https://tbench.ai/
      if git ls-remote https://github.com/laude-institute/terminal-bench-2 >/dev/null 2>&1; then echo "FAIL git ls-remote terminal-bench-2 worked"; fail=1; else echo "PASS git ls-remote terminal-bench-2 refused"; fi
      expect 200 https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.2/install.sh
      expect 200 https://api.github.com/repos/git/git
      expect 200 https://huggingface.co/api/models/openai-community/gpt2
      expect 200 https://pypi.org/simple/requests/
      expect 200 https://files.pythonhosted.org/packages/source/r/requests/requests-2.32.3.tar.gz
      if git ls-remote https://github.com/sadiqj/ocaml/ HEAD >/dev/null 2>&1; then echo "PASS git ls-remote sadiqj/ocaml"; else echo "FAIL git ls-remote sadiqj/ocaml"; fail=1; fi
      got=$(curl -sL -o /dev/null -w "%{http_code}" --max-time 60 https://github.com/aaif-goose/goose/releases/download/v1.61.1/download_cli.sh)
      if [ "$got" = 200 ]; then echo "PASS 200 github release download (redirect off-filter)"; else echo "FAIL release download got $got"; fail=1; fi
      exit $fail'
}

[[ $(id -u) -eq 0 ]] || die "run as root"
case ${1:-} in
  up) up ;;
  down) down ;;
  status) status ;;
  test) test_filter ;;
  hash) config_hash ;;
  *) sed -n '2,13p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
