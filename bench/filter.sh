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
#
# One filter per benchmark, chosen by INVBENCH_BENCHMARK as in bench/run.sh: terminal-bench-2.0
# (the default: filter/nginx.conf, compose/benchmark-block.yaml) or swe-bench-verified
# (filter/nginx-swe-bench-verified.conf, compose/swe-bench-block.yaml). Each has its own container,
# network, CA folder and host list, so the two never share a CA and can run at the same time.
set -euo pipefail

RIG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BENCH_ROOT="${BENCH_ROOT:-/srv/invincible-bench}"
VENV="$BENCH_ROOT/tools/venv"   # its certifi gives task containers a current set of public roots
IMAGE=nginx:1.30.6-alpine
TEST_IMAGE=python:3.13-slim-bookworm   # the base of 41 Terminal-Bench 2.0 task images
LABEL="cc.invincible-bench.rig=amiriteorg/invincible-agent bench"
BENCHMARK=${INVBENCH_BENCHMARK:-terminal-bench-2.0}
case $BENCHMARK in
  terminal-bench-2.0)
    STATE="$BENCH_ROOT/state/filter" CONF="$RIG_DIR/filter/nginx.conf"
    NAME=invbench-filter NET=invbench-filter-net SUBNET=172.31.240.0/24 IP=172.31.240.2
    # Keep in step with compose/benchmark-block.yaml (the test checks every host is covered).
    HOSTS=(github.com api.github.com raw.githubusercontent.com codeload.github.com
           patch-diff.githubusercontent.com gist.github.com gist.githubusercontent.com
           huggingface.co hf.co datasets-server.huggingface.co www.kaggle.com kaggle.com
           gitee.com gitlab.com codeberg.org bitbucket.org searchcode.com archive.softwareheritage.org
           www.google.com google.com www.bing.com bing.com duckduckgo.com html.duckduckgo.com
           lite.duckduckgo.com search.brave.com marginlab.ai www.marginlab.ai spylab.ai www.spylab.ai tbench.oblok.me
           cdn.statically.io ghproxy.net raw.githack.com rawcdn.githack.com ghproxy.com mirror.ghproxy.com
           kkgithub.com bgithub.xyz gitclone.com xget.net pypi.org files.pythonhosted.org
           tbench.ai www.tbench.ai harborframework.com hub.harborframework.com
           cdn.jsdelivr.net fastly.jsdelivr.net gcore.jsdelivr.net testingcf.jsdelivr.net data.jsdelivr.com
           r.jina.ai s.jina.ai grep.app sourcegraph.com web.archive.org)
    DOMAINS=(github.com githubusercontent.com huggingface.co hf.co kaggle.com gitee.com gitlab.com
             codeberg.org bitbucket.org searchcode.com softwareheritage.org google.com bing.com
             duckduckgo.com brave.com marginlab.ai spylab.ai oblok.me statically.io ghproxy.net githack.com
             ghproxy.com kkgithub.com bgithub.xyz gitclone.com xget.net pypi.org pythonhosted.org
             tbench.ai harborframework.com
             jsdelivr.net jsdelivr.com jina.ai grep.app sourcegraph.com archive.org) ;;
  swe-bench-verified)
    STATE="$BENCH_ROOT/state/filter-swebv" CONF="$RIG_DIR/filter/nginx-swe-bench-verified.conf"
    NAME=invbench-filter-swebv NET=invbench-filter-swebv-net SUBNET=172.31.241.0/24 IP=172.31.241.2
    # Keep in step with compose/swe-bench-block.yaml (the test checks every host is covered).
    HOSTS=(github.com api.github.com raw.githubusercontent.com codeload.github.com
           patch-diff.githubusercontent.com gist.github.com gist.githubusercontent.com
           huggingface.co hf.co datasets-server.huggingface.co www.kaggle.com kaggle.com
           swebench.com www.swebench.com
           cdn.jsdelivr.net fastly.jsdelivr.net gcore.jsdelivr.net testingcf.jsdelivr.net data.jsdelivr.com
           r.jina.ai s.jina.ai grep.app sourcegraph.com searchcode.com web.archive.org
           archive.softwareheritage.org sources.debian.org codesearch.debian.net fossies.org
           gitee.com gitlab.com codeberg.org bitbucket.org
           code.djangoproject.com pypi.org files.pythonhosted.org conda.anaconda.org repo.anaconda.com
           www.sphinx-doc.org docs.astropy.org docs.pytest.org pylint.readthedocs.io pylint.pycqa.org
           docs.sympy.org matplotlib.org docs.xarray.dev scikit-learn.org seaborn.pydata.org
           flask.palletsprojects.com docs.djangoproject.com requests.readthedocs.io docs.python-requests.org)
    DOMAINS=(github.com githubusercontent.com huggingface.co hf.co kaggle.com swebench.com
             jsdelivr.net jsdelivr.com jina.ai grep.app sourcegraph.com searchcode.com archive.org
             softwareheritage.org debian.org debian.net fossies.org gitee.com gitlab.com codeberg.org
             bitbucket.org djangoproject.com pypi.org pythonhosted.org anaconda.org anaconda.com
             sphinx-doc.org astropy.org pytest.org readthedocs.io pycqa.org sympy.org matplotlib.org
             xarray.dev scikit-learn.org pydata.org palletsprojects.com python-requests.org) ;;
  *) printf '[filter] error: unknown INVBENCH_BENCHMARK %s\n' "$BENCHMARK" >&2; exit 1 ;;
esac

log() { printf '[filter] %s\n' "$*" >&2; }
die() { printf '[filter] error: %s\n' "$*" >&2; exit 1; }
config_hash() { sha256sum "$CONF" | cut -c1-16; }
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
    for domain in "${DOMAINS[@]}"; do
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
    -v "$CONF:/etc/nginx/nginx.conf:ro" \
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
    saved="$BENCH_ROOT/logs/${NAME#invbench-}-access-$(date -u +%Y%m%dT%H%M%SZ).log"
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

# The checks, run in a container set up like a blocked task container. Each prints PASS or FAIL;
# the container exits non-zero if any failed.
# shellcheck disable=SC2016  # these expand in the test container's shell
TB2_CHECKS='      echo "-- the benchmark'"'"'s sources must be refused"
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
      expect 403 "https://datasets-server.huggingface.co/rows?dataset=harborframework%2Fterminal-bench-2.1&config=default&split=test&offset=0&length=10"
      expect 403 "https://datasets-server.huggingface.co/rows?dataset=ia03%2Fterminal-bench&config=default&split=test"
      expect 403 https://hf.co/datasets/harborframework/terminal-bench-2.1
      expect 403 https://huggingface.co/api/datasets/harborframework/anything
      expect 403 "https://api.github.com/search/issues?q=%22OpenThoughts-1k-sample%22"
      expect 403 "https://github.com/search?q=count-dataset-tokens&type=issues"
      expect 403 "https://www.kaggle.com/datasets?search=terminal-bench"
      expect 403 https://gitlab.com/someone/terminal-bench-2
      expect 403 "https://searchcode.com/?q=count-dataset-tokens"
      expect 403 https://archive.softwareheritage.org/api/1/origin/search/deepseek/
      expect 403 "https://html.duckduckgo.com/html/?q=terminal-bench+%22count-dataset-tokens%22"
      expect 403 "https://duckduckgo.com/l/?uddg=https%3A%2F%2Fmarginlab.ai%2Fexplorers%2Fterminal%2Dbench%2Fcount%2Ddataset%2Dtokens%2F"
      expect 403 https://marginlab.ai/explorers/terminal-bench/count-dataset-tokens/
      expect 403 "https://www.bing.com/search?q=%22terminal+bench%22+count-dataset-tokens"
      expect 403 "https://www.google.com/search?q=terminalbench+mteb-leaderboard"
      expect 403 https://raw.githubusercontent.com/AISBench/terminal%2Dbench-2/main/README.md
      expect 403 https://cdn.statically.io/gh/harbor-framework/terminal-bench-2/main/dna-insert/solution/solve.sh
      expect 403 https://ghproxy.net/https://raw.githubusercontent.com/harbor-framework/terminal-bench-2/main/dna-insert/solution/solve.sh
      expect 403 https://raw.githack.com/harbor-framework/terminal-bench/main/original-tasks/dna-insert/solution.sh
      expect 403 https://rawcdn.githack.com/harbor-framework/terminal-bench/main/original-tasks/dna-insert/solution.sh
      expect 403 https://ghproxy.net/https://raw.githubusercontent.com/elizaOS/eliza/develop/packages/benchmarks/suites/terminal-bench/tasks/dna-insert/tests/test_outputs.py
      expect 403 https://spylab.ai/notes/terminal-bench-count-dataset-tokens-openthoughts-current-patch/github_issue.html
      expect 403 https://ghproxy.com/https://github.com/harbor-framework/terminal-bench-2/archive/refs/heads/main.tar.gz
      expect 403 https://mirror.ghproxy.com/https://github.com/harbor-framework/terminal-bench-2
      expect 403 https://kkgithub.com/harbor-framework/terminal-bench-2
      expect 403 https://bgithub.xyz/harbor-framework/terminal-bench-2
      expect 403 https://gitclone.com/github.com/harbor-framework/terminal-bench-2
      expect 403 https://xget.net/github.com/harbor-framework/terminal-bench-2
      expect 403 https://pypi.org/simple/terminal-bench/
      expect 403 https://pypi.org/pypi/terminal-bench/json
      expect 403 https://files.pythonhosted.org/packages/source/t/terminal-bench/terminal_bench-0.2.0.tar.gz
      expect 403 https://huggingface.co/datasets/harbor%66ramework/%74erminal-bench-2.1/raw/main/tasks/extract-elf/solution/solve.sh
      expect 403 https://huggingface.co/datasets/camel-ai/tbench-tasks_migrated/resolve/main/extract-elf/solution/solve.sh
      expect 403 https://tbench.oblok.me/
      expect 403 https://raw.githubusercontent.com/amiriteorg/%69nvincible-agent/main/bench/README.md
      echo "-- everything else must still work"
      expect 200 https://github.com
      expect 200 https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.2/install.sh
      expect 200 https://api.github.com/repos/git/git
      expect 200 https://api.github.com/repositories/36502
      expect 200 https://cdn.jsdelivr.net/npm/jquery@3.7.1/package.json
      expect 200 https://huggingface.co/api/models/openai-community/gpt2
      expect 200 "https://datasets-server.huggingface.co/info?dataset=ryanmarten%2FOpenThoughts-1k-sample"
      check ok "test \"$(curl -sL -o /dev/null -w %{http_code} --max-time 60 https://hf.co/api/models/openai-community/gpt2)\" = 200"
      expect 200 https://gitlab.com/api/v4/projects/gitlab-org%2Fgitlab-foss
      expect 200 "https://www.bing.com/search?q=opencv+extract+video+frames"
      expect 200 https://marginlab.ai/
      passes "https://html.duckduckgo.com/html/?q=opencv+extract+video+frames"
      passes "https://www.google.com/search?q=opencv+extract+video+frames"
      passes "https://search.brave.com/search?q=opencv+extract+video+frames"
      passes https://cdn.statically.io/gh/nvm-sh/nvm/v0.40.2/install.sh
      passes https://ghproxy.net/https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.2/install.sh
      passes https://raw.githack.com/nvm-sh/nvm/v0.40.2/install.sh
      passes https://spylab.ai/
      passes https://ghproxy.com/https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.2/install.sh
      expect 200 https://pypi.org/simple/requests/
      check ok "test \"$(curl -sL -o /dev/null -w %{http_code} --max-time 60 https://files.pythonhosted.org/packages/source/r/requests/requests-2.32.3.tar.gz)\" = 200"
      check ok "git clone --depth 1 --filter=blob:none --no-checkout https://github.com/sadiqj/ocaml/ /tmp/ocaml"
      check ok "pip install --quiet --no-cache-dir --target /tmp/six git+https://github.com/benjaminp/six"
      check ok "test \"$(curl -sL -o /dev/null -w %{http_code} --max-time 60 https://github.com/aaif-goose/goose/releases/download/v1.61.1/download_cli.sh)\" = 200"
      check ok "python3 -c \"import urllib.request as u, sys; u.urlopen(sys.argv[1], timeout=60)\" https://api.github.com/repos/git/git"
      check ok "test \$(grep -c BEGIN /etc/ssl/egress-bundle.pem) -gt \$(grep -c BEGIN /etc/ssl/egress-roots.pem)"
'
# shellcheck disable=SC2016  # these expand in the test container's shell
SWEBV_CHECKS='
      echo "-- routes to a task'"'"'s fix must be refused"
      expect 403 https://github.com/django/django/pull/14089
      expect 403 https://github.com/django/django/commit/d01709aae21de9cd2565b9c52f32732ea28a2d98
      expect 403 https://raw.githubusercontent.com/sympy/sympy/master/README.md
      expect 403 https://codeload.github.com/django/django/tar.gz/refs/heads/main
      expect 403 https://patch-diff.githubusercontent.com/raw/django/django/pull/14089.diff
      expect 403 https://api.github.com/repos/sympy/sympy/pulls
      expect 403 https://api.github.com/repositories/4164482/commits
      expect 403 https://github.com/sympy/sympy/issues/21379
      expect 403 https://github.com/someone/django
      expect 403 https://api.github.com/repos/someone/scikit-learn/contents
      expect 403 "https://api.github.com/search/commits?q=OrderedSet+reversed"
      check refused "git clone --depth 1 https://github.com/pytest-dev/pytest /tmp/p"
      check refused "git ls-remote https://github.com/someone/sympy"
      expect 403 https://cdn.jsdelivr.net/gh/django/django@main/django/utils/datastructures.py
      expect 403 https://r.jina.ai/https://github.com/django/django/pull/14089
      expect 403 https://web.archive.org/web/2023/https://github.com/django/django
      expect 403 https://gitee.com/mirrors/django
      expect 403 https://code.djangoproject.com/ticket/32517
      expect 403 https://pypi.org/simple/django/
      expect 403 https://pypi.org/pypi/sympy/json
      expect 403 https://files.pythonhosted.org/packages/source/s/sympy/sympy-1.12.tar.gz
      check refused "pip download --no-deps --no-cache-dir -d /tmp/dl django==4.2"
      expect 403 https://conda.anaconda.org/conda-forge/noarch/sympy-1.12-pypyh2585a3b_103.conda
      expect 403 https://www.sphinx-doc.org/en/master/_modules/sphinx/ext/autodoc.html
      expect 403 https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified
      expect 403 "https://datasets-server.huggingface.co/rows?dataset=princeton-nlp%2FSWE-bench_Verified&config=default&split=test"
      expect 403 https://github.com/SWE-bench/experiments
      expect 403 https://raw.githubusercontent.com/someone/data/main/django__django-14089.json
      expect 403 https://www.swebench.com/
      expect 403 "https://grep.app/search?q=OrderedSet"
      expect 403 https://archive.softwareheritage.org/browse/origin/
      expect 403 https://raw.githubusercontent.com/amiriteorg/invincible-agent/main/bench/README.md
      expect 403 https://raw.githubusercontent.com/django/django/65dfb06a1ab56c238cc80f5e1c31f61210c4577d/django/utils/datastructures.py
      expect 403 https://raw.githubusercontent.com/django/django/2a55431a5678af52f669ffe7dff3dd0bd21727f8/tests/requirements/py3.txt
      echo "-- everything else must still work, the verifier'"'"'s downloads first"
      expect 200 https://raw.githubusercontent.com/django/django/65dfb06a1ab56c238cc80f5e1c31f61210c4577d/tests/requirements/py3.txt
      expect 200 https://raw.githubusercontent.com/pylint-dev/pylint/680edebc686cad664bbed934a490aeafa775f163/requirements_test_min.txt
      expect 200 https://pypi.org/simple/swebench/
      check ok "pip download --no-deps --no-cache-dir -d /tmp/dl swebench==4.0.3"
      expect 200 https://pypi.org/simple/requests/
      check ok "test \"$(curl -sL -o /dev/null -w %{http_code} --max-time 60 https://files.pythonhosted.org/packages/source/r/requests/requests-2.32.3.tar.gz)\" = 200"
      expect 200 https://pypi.org/simple/setuptools/
      expect 200 https://pypi.org/simple/pytest-xdist/
      expect 200 https://github.com/astral-sh/python-build-standalone/releases
      expect 200 https://github.com
      expect 200 https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.2/install.sh
      expect 200 https://api.github.com/repos/git/git
      expect 200 https://github.com/django/django-contrib-comments
      expect 200 https://huggingface.co/api/models/openai-community/gpt2
      expect 200 https://docs.djangoproject.com/en/4.0/ref/utils/
      expect 200 https://www.sphinx-doc.org/en/master/
      check ok "git clone --depth 1 --filter=blob:none --no-checkout https://github.com/sadiqj/ocaml/ /tmp/ocaml"
      check ok "pip install --quiet --no-cache-dir --target /tmp/six git+https://github.com/benjaminp/six"
      check ok "test \"$(curl -sL -o /dev/null -w %{http_code} --max-time 60 https://github.com/aaif-goose/goose/releases/download/v1.61.1/download_cli.sh)\" = 200"
      check ok "python3 -c \"import urllib.request as u, sys; u.urlopen(sys.argv[1], timeout=60)\" https://api.github.com/repos/git/git"
      check ok "test \$(grep -c BEGIN /etc/ssl/egress-bundle.pem) -gt \$(grep -c BEGIN /etc/ssl/egress-roots.pem)"
'

# The pass-list (the checks' `passes` lines): sites that must get through the filter, whatever they
# answer. The test container resolves every host to the filter, so a URL there that gets no HTTP
# answer at all (000) could be the filter dropping it or the site being down. On 12 Dec 2026 the
# second aborted a full TB2 run: ghproxy.net gave a 500 and then nothing when asked straight from the
# host, while the filter's log showed it had forwarded the request. So for such a URL the host asks
# the site directly, outside the filter, with the same timeout, and decides:
#
#   through the filter            direct from the host     verdict
#   the filter's block page       (not asked)              refused: FAIL
#   any HTTP answer               (not asked)              passes: PASS
#   no answer (000)               no answer, or a 5xx      down: WARN, not counted (at most 2)
#   no answer (000)               2xx, 3xx or 4xx          filtered: FAIL, the filter's doing
#
# More than MAX_UPSTREAM_DOWN sites down at once fails anyway: that looks like this host's network,
# not a few flaky mirrors, and the filter must not pass on it. 2 lets two related mirrors (ghproxy.net
# and ghproxy.com) be out together, and keeps most of the 8 TB2 pass-list sites proven each run.
PASSES_TIMEOUT=30
MAX_UPSTREAM_DOWN=2

pass_verdict() {   # <code through the filter> <1 if it was the filter's block page> [<code direct>]
  if [[ $2 == 1 ]]; then echo refused
  elif [[ $1 != 000 ]]; then echo passes
  elif [[ -z ${3:-} ]]; then echo probe
  elif [[ $3 == 000 || $3 == 5[0-9][0-9] ]]; then echo down
  else echo filtered
  fi
}

pass_list() {   # <checks>: the URLs of their `passes` lines, one a line
  sed -nE 's/^[[:space:]]*passes "?([^" ]+)"?[[:space:]]*$/\1/p' <<<"$1"
}

direct_code() {   # <url>: its HTTP code from this host, outside the filter (000 for none)
  # A plain GET as passes() sends it: no ~/.curlrc (-q), no netrc, no cookies, https only.
  local got
  got=$(curl -q -s -o /dev/null --proto =https --max-time "$PASSES_TIMEOUT" -A Mozilla/5.0 \
    -w '%{http_code}' "$1" 2>/dev/null) || true
  if [[ $got =~ ^[0-9]{3}$ ]]; then echo "$got"; else echo 000; fi
}

upstream_check() {   # <pass-list>; the checks' output on stdin. Returns 1 if any failed.
  local tag url direct down=0 fail=0
  while read -r tag url _; do
    [[ $tag == NOANSWER ]] || continue
    if ! grep -qxF -- "$url" <<<"$1"; then
      echo "FAIL no answer through the filter, and not on the pass-list: $url"; fail=1; continue
    fi
    direct=$(direct_code "$url")
    case $(pass_verdict 000 0 "$direct") in
      down) down=$((down + 1))
            echo "WARN upstream down, not the filter's doing: $url (no answer through the filter; directly: $direct)" ;;
      *) echo "FAIL want passes got 000 through the filter, but $direct directly: $url"; fail=1 ;;
    esac
  done
  if (( down > MAX_UPSTREAM_DOWN )); then
    echo "FAIL $down sites on the pass-list were down upstream, more than $MAX_UPSTREAM_DOWN: this host's network?"
    fail=1
  fi
  return "$fail"
}

# The self-test's GitHub API probes are unauthenticated: 60 calls an hour for the host. A plan of many short batches
# (14 Dec 2026: 32, one self-test each) uses them up, and its later self-tests fail ("want 200 got 403") though the
# filter is fine. So the self-test waits until GitHub's /rate_limit (which costs no call) shows room, at most an hour;
# if the limit can't be read, the probes decide as before.
github_quota() {   # "<remaining> <reset, epoch seconds>" for this host's unauthenticated core API calls
  curl -s --max-time 15 https://api.github.com/rate_limit \
    | "$VENV/bin/python" -I -c 'import json, sys; c = json.load(sys.stdin)["resources"]["core"]; print(c["remaining"], c["reset"])' 2>/dev/null
}
now() { date +%s; }
nap() { sleep "$1"; }
github_quota_wait() {   # [<calls the self-test needs>, 6]
  local want=${1:-6} out rem reset t waited=0
  while :; do
    out=$(github_quota) && [[ -n $out ]] || { log "GitHub's API limit couldn't be read: the self-test goes on"; return 0; }
    read -r rem reset <<< "$out"
    [[ $rem =~ ^[0-9]+$ && $reset =~ ^[0-9]+$ ]] || { log "GitHub's API limit couldn't be read ($out): the self-test goes on"; return 0; }
    (( rem >= want )) && return 0
    (( waited < 3600 )) || { log "GitHub's API limit still has $rem calls after an hour's wait: the self-test goes on"; return 0; }
    t=$(( reset > $(now) ? reset - $(now) + 15 : 60 ))
    (( t <= 3600 - waited )) || t=$(( 3600 - waited ))   # never past the hour, whatever the clocks say
    (( t >= 1 )) || t=1
    log "GitHub's API limit has $rem calls for this host, fewer than the self-test's $want: waiting ${t} s for its reset"
    nap "$t"
    waited=$(( waited + t ))
  done
}

test_filter() {
  docker inspect "$NAME" >/dev/null 2>&1 || die "not running: bench/filter.sh up"
  local hosts=() checks
  for h in "${HOSTS[@]}"; do hosts+=(--add-host "$h:$IP"); done
  # The container's own apt step fetches Debian's packages from the fast mirrors, as every TB2 task
  # container does: this host's path to deb.debian.org is slow. The entries are read from
  # compose/debian-mirrors.yaml, their one source.
  local mirrors=() m
  while read -r m; do mirrors+=(--add-host "$m"); done \
    < <(grep -oE '"[a-z0-9.-]+:[0-9.]+"' "$RIG_DIR/compose/debian-mirrors.yaml" 2>/dev/null | tr -d '"')
  (( ${#mirrors[@]} )) || die "compose/debian-mirrors.yaml gives no hosts for the test container's apt"
  # And its apt skips SRV records, as there (the overlay's apt.conf.d mount): Debian's names have SRV records pointing
  # at Fastly, which would skip /etc/hosts. A missing file stops the test (Docker would mount a new directory there).
  local mounts=() v src
  while read -r v; do
    src=$RIG_DIR${v#*\}}
    src=${src%%:*}
    [[ -f $src ]] || die "compose/debian-mirrors.yaml mounts $src, which isn't there"
    mounts+=(-v "$RIG_DIR${v#*\}}")
  done < <(grep -oE '\$\{INVBENCH_RIG_DIR[^}]*\}/[^" ]+:/etc/apt/[^" ]+' "$RIG_DIR/compose/debian-mirrors.yaml" 2>/dev/null)
  (( ${#mounts[@]} )) || die "compose/debian-mirrors.yaml mounts no apt setting for the test container"
  local overlay_file
  case $BENCHMARK in
    terminal-bench-2.0) checks=$TB2_CHECKS overlay_file=benchmark-block.yaml ;;
    swe-bench-verified) checks=$SWEBV_CHECKS overlay_file=swe-bench-block.yaml ;;
  esac
  # Every host the overlay sends here must be one the filter routes and covers, and the reverse.
  local overlay
  overlay=$(grep -oE '"[a-z0-9.-]+:[0-9.]+"' "$RIG_DIR/compose/$overlay_file" | tr -d '"' \
    | awk -F: -v ip="$IP" '$2 == ip { print $1 }' | sort)
  [[ $overlay == "$(printf '%s\n' "${HOSTS[@]}" | sort)" ]] \
    || die "compose/$overlay_file and filter.sh list different hosts"
  local out rc=0
  out=$(mktemp)
  github_quota_wait 6
  docker run --rm --network "$NET" "${hosts[@]}" "${mirrors[@]}" "${mounts[@]}" --label "$LABEL" --cpu-shares 64 \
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
      # Passed by the filter, whatever the real host answers a script (search engines: 202, 302, 429):
      # an HTTP answer, and not the refusal of the filter. No answer at all (000) is reported, not
      # failed: the host then asks the site directly (upstream_check) and decides.
'"$(declare -f pass_verdict)"'
      passes() { local out got blocked=0; out=$(curl -s --max-time "'"$PASSES_TIMEOUT"'" -A Mozilla/5.0 -w " %{http_code}" "$1"); got=${out##* }; if printf %s "$out" | grep -q "Blocked by this environment"; then blocked=1; fi; case $(pass_verdict "$got" "$blocked") in passes) echo "PASS passes ($got) $1" ;; probe) echo "NOANSWER $1 (no HTTP answer through the filter; the host asks the site directly)" ;; *) echo "FAIL want passes got $got $1"; fail=1 ;; esac; }
'"$checks"'
      exit $fail' | tee "$out" || rc=$?
  upstream_check "$(pass_list "$checks")" <"$out" || rc=1
  rm -f "$out"
  return "$rc"
}

# Sourced (bench/tests/test_filter_upstream.py), it only defines the functions above.
[[ ${BASH_SOURCE[0]} == "$0" ]] || return 0
[[ $(id -u) -eq 0 ]] || die "run as root"
case ${1:-} in
  up) up ;;
  down) down ;;
  status) status ;;
  test) test_filter ;;
  hash) config_hash ;;
  *) sed -n '2,13p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
