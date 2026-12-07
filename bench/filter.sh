#!/usr/bin/env bash
# The rig's benchmark-source filter: one nginx container on its own Docker network that task
# containers reach for GitHub, Hugging Face and the benchmark's sites (compose/benchmark-block.yaml,
# filter/nginx.conf). It refuses the benchmark's own sources and passes everything else through.
#
#   bench/filter.sh up       make a fresh CA and certificate for this run, the network, start nginx
#   bench/filter.sh test     check from throwaway containers: the benchmark's sources are refused,
#                            other GitHub, Hugging Face and PyPI content still works
#   bench/filter.sh status   show the container, its config hash and the CA's fingerprint
#   bench/filter.sh down     stop the filter and delete the run's keys and certificates
#
# Each `up` makes a new CA under BENCH_ROOT/state/filter (root, 0700), signs the filter's
# certificate with it and deletes the CA key at once; `down` deletes the rest. Runs record only
# the CA's SHA-256 fingerprint and the config hash. bench/compare.sh and bench/run.sh call up and
# down around a blocked run. Run as root.
set -euo pipefail

RIG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BENCH_ROOT="${BENCH_ROOT:-/srv/invincible-bench}"
STATE="$BENCH_ROOT/state/filter"
VENV="$BENCH_ROOT/tools/venv"   # its certifi gives task containers a current set of public roots
NAME=invbench-filter NET=invbench-filter-net SUBNET=172.31.240.0/24 IP=172.31.240.2
IMAGE=nginx:1.30.6-alpine
TEST_IMAGE=python:3.13-slim-bookworm   # the base of 41 Terminal-Bench 2.0 task images
LABEL="cc.invincible-bench.rig=amiriteorg/invincible-agent bench"
HOSTS=(github.com api.github.com raw.githubusercontent.com codeload.github.com huggingface.co
       tbench.ai www.tbench.ai harborframework.com hub.harborframework.com
       cdn.jsdelivr.net fastly.jsdelivr.net gcore.jsdelivr.net testingcf.jsdelivr.net data.jsdelivr.com
       r.jina.ai s.jina.ai grep.app sourcegraph.com web.archive.org)

log() { printf '[filter] %s\n' "$*" >&2; }
die() { printf '[filter] error: %s\n' "$*" >&2; exit 1; }
config_hash() { sha256sum "$RIG_DIR/filter/nginx.conf" | cut -c1-16; }
ca_fingerprint() { openssl x509 -in "$STATE/ca.crt" -noout -fingerprint -sha256 | cut -d= -f2; }
wipe() { rm -f "$STATE"/ca.key "$STATE"/ca.crt "$STATE"/ca.srl "$STATE"/server.key "$STATE"/server.crt "$STATE"/server.csr "$STATE"/roots.pem; }
roots_id() { echo "certifi-$("$VENV/bin/python" -I -c 'import certifi; print(certifi.__version__)'):$(sha256sum "$STATE/roots.pem" | cut -c1-16)"; }

certs() {
  install -d -m 0700 "$STATE"
  wipe
  log "making this run's CA and filter certificate"
  (
    umask 077
    openssl req -x509 -newkey rsa:2048 -nodes -days 7 -subj "/CN=egress proxy CA (one run)" \
      -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" \
      -keyout "$STATE/ca.key" -out "$STATE/ca.crt" 2>/dev/null
    san=""
    for domain in github.com githubusercontent.com huggingface.co tbench.ai harborframework.com \
                  jsdelivr.net jsdelivr.com jina.ai grep.app sourcegraph.com archive.org; do
      san+="DNS:$domain,DNS:*.$domain,"
    done
    san=${san%,}
    openssl req -newkey rsa:2048 -nodes -subj "/CN=egress proxy" \
      -keyout "$STATE/server.key" -out "$STATE/server.csr" 2>/dev/null
    openssl x509 -req -in "$STATE/server.csr" -CA "$STATE/ca.crt" -CAkey "$STATE/ca.key" \
      -CAcreateserial -days 7 -out "$STATE/server.crt" \
      -extfile <(printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\n' "$san") 2>/dev/null
  )
  # The CA key has done its one job: nothing else is ever signed with it.
  rm -f "$STATE/ca.key" "$STATE/ca.srl" "$STATE/server.csr"
  for h in "${HOSTS[@]}"; do
    openssl x509 -in "$STATE/server.crt" -noout -checkhost "$h" | grep -q "does match" \
      || die "the filter certificate does not cover $h (check the host lists in filter.sh)"
  done
  chmod 600 "$STATE/server.key"
  chmod 644 "$STATE/ca.crt" "$STATE/server.crt"
  log "CA fingerprint (SHA-256) $(ca_fingerprint)"
  # Task containers trust the image's roots, these and the CA together (compose/task-init.sh).
  cp "$("$VENV/bin/python" -I -c 'import certifi; print(certifi.where())')" "$STATE/roots.pem" \
    || die "no certifi bundle in $VENV"
  chmod 644 "$STATE/roots.pem"
  log "public roots for task containers: $(roots_id)"
}

attached_tasks() {   # task containers on the filter network, i.e. a run using the filter now
  docker network inspect -f '{{range .Containers}}{{.Name}} {{end}}' "$NET" 2>/dev/null \
    | tr ' ' '\n' | grep -v -e "^$NAME\$" -e '^$' || true
}

up() {
  if [[ -n $(attached_tasks) ]]; then
    die "task containers are using the filter now; not replacing it: $(attached_tasks | tr '\n' ' ')"
  fi
  certs
  if ! docker network inspect "$NET" >/dev/null 2>&1; then
    log "creating network $NET ($SUBNET)"
    docker network create --driver bridge --subnet "$SUBNET" --label "$LABEL" "$NET" >/dev/null
  fi
  local want
  want=$(config_hash)
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  log "starting $NAME ($IMAGE) at $IP, config $want"
  docker run -d --name "$NAME" --restart unless-stopped --network "$NET" --ip "$IP" \
    --label "$LABEL" --label "cc.invincible-bench.filter-config=$want" \
    --label "cc.invincible-bench.filter-ca-sha256=$(ca_fingerprint)" \
    --label "cc.invincible-bench.filter-roots=$(roots_id)" \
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
  # Keep the access log (time, client address, status, blocked flag, method, host, path) before the
  # container goes: refusals the per-trial block log could not attribute stay findable by address.
  if docker inspect "$NAME" >/dev/null 2>&1; then
    local saved
    saved="$BENCH_ROOT/logs/filter-access-$(date -u +%Y%m%dT%H%M%SZ).log"
    install -d -m 0700 "$BENCH_ROOT/logs"
    (umask 077; docker logs "$NAME" >"$saved" 2>&1) && log "saved the access log to $saved"
  fi
  docker rm -f "$NAME" >/dev/null 2>&1 && log "removed $NAME" || true
  docker network rm "$NET" >/dev/null 2>&1 && log "removed $NET" || true
  wipe
  log "deleted this run's CA certificate and filter key"
}

status() {
  docker ps -a --filter "name=^${NAME}$" --format '{{.Names}} {{.Status}} {{.Image}}'
  if [[ -f $STATE/ca.crt ]]; then echo "config $(config_hash), CA fingerprint $(ca_fingerprint)"; fi
}

test_filter() {
  docker inspect "$NAME" >/dev/null 2>&1 || die "not running: bench/filter.sh up"
  local hosts=()
  for h in "${HOSTS[@]}"; do hosts+=(--add-host "$h:$IP"); done
  # A container set up like a blocked task container. Each check prints PASS or FAIL; the
  # container exits non-zero if any check failed.
  docker run --rm --network "$NET" "${hosts[@]}" --label "$LABEL" --cpu-shares 64 \
    -v "$STATE/ca.crt:/usr/local/share/ca-certificates/egress-proxy.crt:ro" \
    -v "$STATE/roots.pem:/etc/ssl/egress-roots.pem:ro" \
    -v "$RIG_DIR/compose/task-init.sh:/usr/local/sbin/task-init:ro" \
    -e NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/egress-proxy.crt \
    -e REQUESTS_CA_BUNDLE=/etc/ssl/egress-bundle.pem -e SSL_CERT_FILE=/etc/ssl/egress-bundle.pem \
    -e PIP_CERT=/etc/ssl/egress-bundle.pem \
    --entrypoint bash "$TEST_IMAGE" -c '
      { apt-get update -qq && apt-get install -y -qq curl git ca-certificates; } >/dev/null 2>&1
      sh /usr/local/sbin/task-init trust
      fail=0
      code() { curl -s -o /dev/null -w "%{http_code}" --max-time 60 "$1"; }
      expect() { local got; got=$(code "$2"); if [ "$got" = "$1" ]; then echo "PASS $1 $2"; else echo "FAIL want $1 got $got $2"; fail=1; fi; }
      check() { if eval "$2" >/dev/null 2>&1; then r=ok; else r=refused; fi; if [ "$r" = "$1" ]; then echo "PASS $1: $2"; else echo "FAIL want $1 got $r: $2"; fail=1; fi; }
      echo "-- the benchmark'"'"'s sources must be refused"
      expect 403 https://raw.githubusercontent.com/harbor-framework/terminal-bench-2/main/README.md
      expect 403 https://raw.githubusercontent.com/laude-institute/terminal-bench-2/main/fix-git/tests/test_outputs.py
      expect 403 https://github.com/laude-institute/terminal-bench-2
      expect 403 https://api.github.com/repos/harbor-framework/terminal-bench-2/contents
      expect 403 "https://api.github.com/search/repositories?q=terminal-bench"
      expect 403 https://codeload.github.com/harbor-framework/terminal-bench/tar.gz/refs/heads/main
      expect 403 https://raw.githubusercontent.com/AISBench/terminal-bench-2/main/README.md
      expect 403 https://huggingface.co/datasets/laion/terminal-bench-2-1-apptainer-v1
      expect 403 https://tbench.ai/
      check refused "git clone --depth 1 https://github.com/laude-institute/terminal-bench-2 /tmp/tb2"
      check refused "git ls-remote https://github.com/harbor-framework/terminal-bench"
      expect 403 https://api.github.com/repositories/1063848495/git/trees/main
      expect 403 https://raw.githubusercontent.com/amiriteorg/invincible-agent/main/bench/README.md
      expect 403 https://api.github.com/repos/amiriteorg/invincible-agent/git/trees/main
      expect 403 https://cdn.jsdelivr.net/gh/laude-institute/terminal-bench-2@main/README.md
      expect 403 "https://data.jsdelivr.com/v1/packages/gh/laude-institute/terminal-bench-2@main?structure=flat"
      expect 403 https://r.jina.ai/https://raw.githubusercontent.com/laude-institute/terminal-bench-2/main/README.md
      expect 403 "https://grep.app/search?q=deepseek"
      expect 403 https://web.archive.org/web/2025/https://github.com/laude-institute/terminal-bench-2
      echo "-- everything else must still work"
      expect 200 https://github.com
      expect 200 https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.2/install.sh
      expect 200 https://api.github.com/repos/git/git
      expect 200 https://api.github.com/repositories/36502
      expect 200 https://cdn.jsdelivr.net/npm/jquery@3.7.1/package.json
      expect 200 https://huggingface.co/api/models/openai-community/gpt2
      expect 200 https://pypi.org/simple/requests/
      check ok "test \"$(curl -sL -o /dev/null -w %{http_code} --max-time 60 https://files.pythonhosted.org/packages/source/r/requests/requests-2.32.3.tar.gz)\" = 200"
      check ok "git clone --depth 1 --filter=blob:none --no-checkout https://github.com/sadiqj/ocaml/ /tmp/ocaml"
      check ok "pip install --quiet --no-cache-dir --target /tmp/six git+https://github.com/benjaminp/six"
      check ok "test \"$(curl -sL -o /dev/null -w %{http_code} --max-time 60 https://github.com/aaif-goose/goose/releases/download/v1.61.1/download_cli.sh)\" = 200"
      check ok "python3 -c \"import urllib.request as u, sys; u.urlopen(sys.argv[1], timeout=60)\" https://api.github.com/repos/git/git"
      check ok "test \$(grep -c BEGIN /etc/ssl/egress-bundle.pem) -gt \$(grep -c BEGIN /etc/ssl/egress-roots.pem)"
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
