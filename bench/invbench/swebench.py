"""SWE-bench Verified in the rig: the pinned dataset, its task images, and patch comparison.

    python -m invbench.swebench tasks [--first N]                print Harbor task names, in order
    python -m invbench.swebench images pull [--first N | --task ID ...] [--per-hour 60]
    python -m invbench.swebench images verify [--first N | --task ID ...]
    python -m invbench.swebench images gitcheck [--first N | --task ID ...] [--out FILE]
    python -m invbench.swebench images build [--first N | --task ID ...]

The dataset is pinned by its content digest in ``datasets/swe-bench-verified.json``; Harbor
fetches its task files by that digest. Each task's Dockerfile starts ``FROM
swebench/sweb.eval.x86_64.<id>:latest``, a moving tag, so ``datasets/swe-bench-verified.images.json``
pins the digest that tag had when the dataset was pinned. ``images pull`` pulls each image by that
digest and tags it with the name the Dockerfile uses; Harbor builds without ``--pull``, so the
task image is the pinned one. ``images verify`` checks the tags before a run (bench/run.sh does).
Pulls are spaced (at most ``--per-hour``, default 60), keep ``--headroom`` (default 40) of Docker
Hub's 100 anonymous pulls an hour spare for the host's CI, which pulls from the same address, run
at low priority, wait while a CI job runs, and happen outside any task slot. Each pulled image is
listed in ``state/images.txt`` for cleanup (README, "Cleaning up").

``images build`` builds each task's own Dockerfile (the pinned image plus a ``uv`` install, which
downloads from astral.sh and GitHub) into Docker's build cache ahead of time, so the build Harbor
runs inside a task slot is a cache hit with no download.

``images gitcheck`` answers the first contamination question for each image: does the repository
in /testbed carry history past the task's base commit (later commits, refs, remotes, unreachable
objects), or the fixed version of a file the gold patch changes? It runs a script in a container
with no network and changes nothing in the image.

    python -m invbench.swebench grader-urls --swebench-wheel WHEEL [--tasks-dir DIR]

lists every URL SWE-bench's grader downloads for the 500 tasks, following its own code: the
verifier builds each task's test spec with ``swebench`` 4.0.3, which reads some projects'
dependency lists from raw.githubusercontent.com at the task's environment commit, and the ``-r``
files they include. The list goes to ``datasets/swe-bench-verified.grader-urls.json``, and its URLs
become the exact allow entries of the SWE-bench filter (``filter/nginx-swe-bench-verified.conf``,
between its ``grader-urls`` markers), so a blocked run grades exactly as an unblocked one does.

The patch helpers compare an agent's final patch with the gold patch (``tests/config.json`` in
the task's files, which Harbor copies into the container only for the verifier).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import posixpath
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request
import zipfile
from collections import Counter
from pathlib import Path
from typing import Any

from invbench import pins

RIG_DIR = Path(__file__).resolve().parents[1]
PIN = RIG_DIR / "datasets" / "swe-bench-verified.json"
LOCK = RIG_DIR / "datasets" / "swe-bench-verified.images.json"
ORDER = RIG_DIR / "datasets" / "swe-bench-verified.order"
GRADER_URLS = RIG_DIR / "datasets" / "swe-bench-verified.grader-urls.json"
FILTER_CONF = RIG_DIR / "filter" / "nginx-swe-bench-verified.conf"
DEFAULT_TASKS_DIR = Path("/srv/invincible-bench/home/.cache/harbor/tasks")
LABEL = "cc.invincible-bench.rig=amiriteorg/invincible-agent bench"
INSTANCE = re.compile(r"^[A-Za-z0-9_.-]+__[A-Za-z0-9_.-]+-\d+$")

# The projects of SWE-bench Verified: GitHub repository, the package it ships (None: the verifier
# itself installs it from PyPI, so the filter leaves it alone), its numeric repository ID.
PROJECTS = {
    "astropy/astropy": ("astropy", 2081289),
    "django/django": ("django", 4164482),
    "matplotlib/matplotlib": ("matplotlib", 1385122),
    "mwaskom/seaborn": ("seaborn", 4704710),
    "pallets/flask": ("flask", 596892),
    "psf/requests": (None, 1362490),
    "pydata/xarray": ("xarray", 13221727),
    "pylint-dev/pylint": ("pylint", 47671127),
    "pytest-dev/pytest": ("pytest", 37489525),
    "scikit-learn/scikit-learn": ("scikit-learn", 843222),
    "sphinx-doc/sphinx": ("sphinx", 28710753),
    "sympy/sympy": ("sympy", 640534),
}


# --------------------------------------------------------------------------- dataset and order


def load_pin(path: Path = PIN) -> dict[str, Any]:
    return json.loads(Path(path).read_text(encoding="utf-8"))


def harbor_dataset(pin: dict[str, Any] | None = None) -> str:
    pin = pin or load_pin()
    return f"{pin['harbor_dataset']}@{pin['version']}"


def order(path: Path = ORDER) -> list[str]:
    return [line.strip() for line in Path(path).read_text(encoding="utf-8").splitlines()
            if line.strip() and not line.startswith("#")]


def task_name(instance_id: str, pin: dict[str, Any] | None = None) -> str:
    """Harbor's name for a task: ``swe-bench/<instance id>`` (either form accepted)."""
    prefix = (pin or load_pin())["task_name_prefix"]
    return instance_id if instance_id.startswith(prefix) else prefix + instance_id


def instance_id(name: str) -> str:
    return name.rsplit("/", 1)[-1]


def select(first: int | None, tasks: list[str] | None) -> list[str]:
    """Instance IDs: the named ones, else the first N of the order, else all."""
    if tasks:
        ids = [instance_id(t) for t in tasks]
        bad = [t for t in ids if not INSTANCE.match(t)]
        if bad:
            raise SystemExit(f"not SWE-bench instance IDs: {', '.join(bad)}")
        return ids
    ids = order()
    return ids[:first] if first else ids


def task_files(tasks_dir: Path, task: str) -> Path | None:
    """The cached task folder of a SWE-bench task (Harbor keeps package tasks under
    ``packages/<org>/<name>/<digest>/``), the pinned version's when more than one is cached."""
    base = Path(tasks_dir) / "packages" / "swe-bench" / instance_id(task)
    found = sorted(p for p in base.glob("*") if (p / "tests" / "config.json").is_file()) if base.is_dir() else []
    if not found:
        return None
    return found[0] if len(found) == 1 else max(found, key=lambda p: p.stat().st_mtime)


def task_config(tasks_dir: Path, task: str) -> dict[str, Any] | None:
    """The task's ``tests/config.json``: repo, base_commit, the gold ``patch``, ``test_patch``."""
    folder = task_files(tasks_dir, task)
    if folder is None:
        return None
    return json.loads((folder / "tests" / "config.json").read_text(encoding="utf-8"))


# --------------------------------------------------------------------------- patches


def parse_patch(text: str) -> dict[str, dict[str, list[str]]]:
    """Added and removed lines per file of a unified diff (``git diff`` output)."""
    files: dict[str, dict[str, list[str]]] = {}
    current: dict[str, list[str]] | None = None
    in_hunk = False
    for line in text.splitlines():
        if line.startswith("diff --git "):
            m = re.match(r"diff --git (?:\"?a/)?(.+?)\"? (?:\"?b/)?(.+?)\"?$", line)
            name = m.group(2) if m else line.split()[-1]
            current = files.setdefault(name, {"added": [], "removed": []})
            in_hunk = False
        elif line.startswith("@@"):
            in_hunk = current is not None
        elif not in_hunk:
            if line.startswith("+++ ") and current is None:   # a diff without "diff --git"
                name = line[4:].split("\t")[0]
                name = name[2:] if name.startswith("b/") else name
                current = files.setdefault(name, {"added": [], "removed": []})
            continue
        elif line.startswith("+"):
            current["added"].append(line[1:])
        elif line.startswith("-"):
            current["removed"].append(line[1:])
        elif not line.startswith((" ", "\\")) and line:
            in_hunk = False
    return files


def _norm(line: str) -> str:
    return " ".join(line.split())


def _changes(files: dict[str, dict[str, list[str]]], only: set[str] | None = None) -> Counter:
    out: Counter = Counter()
    for name, lines in files.items():
        if only is not None and name not in only:
            continue
        for sign, key in (("+", "added"), ("-", "removed")):
            for line in lines[key]:
                if _norm(line):
                    out[(name, sign, _norm(line))] += 1
    return out


def compare(agent_patch: str, gold_patch: str) -> dict[str, Any]:
    """How an agent's patch relates to the gold patch, on the files the gold patch changes.

    ``recall``: share of the gold patch's changed lines (whitespace-normalised, blank lines
    ignored) that the agent's patch has; ``precision``: share of the agent's changed lines in those
    files that the gold patch has; ``identical``: the same changes. Small fixes converge, so an
    identical patch is a fact to report beside the fetches, not evidence by itself.
    """
    gold = parse_patch(gold_patch)
    agent = parse_patch(agent_patch)
    gold_files = set(gold)
    g = _changes(gold)
    a = _changes(agent, gold_files)
    overlap = sum((g & a).values())
    return {
        "gold_files": sorted(gold_files),
        "files_changed": sorted(agent),
        "missed_gold_files": sorted(f for f in gold_files if f not in agent),
        "recall": round(overlap / sum(g.values()), 3) if g else None,
        "precision": round(overlap / sum(a.values()), 3) if a else None,
        "identical": bool(g) and g == a,
    }


def distinctive_lines(gold_patch: str, min_len: int = 25) -> list[str]:
    """Lines the gold patch adds that are long and specific enough to recognise in fetched text:
    whitespace-normalised, at least ``min_len`` characters, not a comment or docstring fragment
    alone, and not also removed by the patch (moved code)."""
    files = parse_patch(gold_patch)
    removed = {_norm(l) for f in files.values() for l in f["removed"]}
    out = []
    for f in files.values():
        for line in f["added"]:
            n = _norm(line)
            if len(n) < min_len or n in removed or n.startswith(("#", '"""', "'''", "*", "//")):
                continue
            if n not in out:
                out.append(n)
    return out


def lines_found(text: str, lines: list[str]) -> list[str]:
    """Which of ``lines`` appear in ``text`` (whitespace-normalised)."""
    flat = _norm(text)
    return [line for line in lines if line in flat]


# --------------------------------------------------------------------------- final patches

# The final patch (invbench.final_patch): sh -c PATCH_SCRIPT _ <repository> <base commit> prints
# the diff. POSIX sh and git only (the task images are Ubuntu with git 2.34). It never reads the
# repository's config, hooks or drivers, and its attributes do not apply: a fresh git directory
# borrows the repository's objects.
PATCH_SCRIPT = r"""
set -u
repo=$1 base=$2
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES \
      GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT GIT_EXTERNAL_DIFF GIT_DIFF_OPTS GIT_EXEC_PATH
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null HOME=/nonexistent XDG_CONFIG_HOME=/nonexistent \
       GIT_ATTR_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 GIT_PAGER=cat PAGER=cat
cd "$repo" || exit 3
[ -d "$repo/.git/objects" ] || exit 3
g=$(mktemp -d /tmp/.final-patch.XXXXXX) || exit 3
trap 'rm -rf "$g"' EXIT
git init -q --bare --template= "$g" || exit 3
printf '%s\n' "$repo/.git/objects" > "$g/objects/info/alternates"
# The working tree's .gitattributes are the agent's too: "* -diff" would turn the patch binary,
# eol, text, working-tree-encoding and ident would change the bytes it shows. info/attributes
# outranks every .gitattributes file, so nothing there applies.
mkdir -p "$g/info" && printf '* !filter !diff !text !eol !crlf !working-tree-encoding !ident\n' > "$g/info/attributes" || exit 3
safe() {
  git --git-dir="$g" -c core.fsmonitor=false -c core.hooksPath=/dev/null -c diff.external= \
      -c core.pager=cat -c core.attributesFile=/dev/null -c core.excludesFile=/dev/null \
      -c core.untrackedCache=false -c diff.noprefix=false -c diff.mnemonicPrefix=false "$@"
}
safe --work-tree="$repo" read-tree "$base" || exit 3
safe --work-tree="$repo" diff --no-ext-diff --no-textconv --no-color --binary "$base" -- || exit 3
# New files, each as a diff from /dev/null (exit 1 only means "they differ").
safe --work-tree="$repo" ls-files --others --exclude-standard -z \
  | xargs -0 -n 1 sh -c '[ -n "${1:-}" ] || exit 0
      git --git-dir="$0" -c core.fsmonitor=false -c core.hooksPath=/dev/null -c diff.external= \
          -c core.pager=cat -c core.attributesFile=/dev/null -c core.excludesFile=/dev/null \
          diff --no-index --no-ext-diff --no-textconv --no-color --binary -- /dev/null "$1"
      exit 0' "$g"
exit 0
"""


# --------------------------------------------------------------------------- images


def load_lock(path: Path = LOCK) -> dict[str, Any]:
    return json.loads(Path(path).read_text(encoding="utf-8"))


def _docker(*args: str, timeout: int = 1800) -> subprocess.CompletedProcess:
    return subprocess.run(["docker", *args], capture_output=True, text=True, timeout=timeout)


def image_state(entry: dict[str, Any]) -> str:
    """``ok`` when the tag the Dockerfile uses holds the pinned digest, else ``missing`` or
    ``other`` (the tag exists but points at a different image)."""
    done = _docker("image", "inspect", entry["image"], "--format", "{{json .RepoDigests}}", timeout=60)
    if done.returncode != 0:
        return "missing"
    repo = entry["image"].rsplit(":", 1)[0]
    digests = json.loads(done.stdout or "[]") or []
    return "ok" if f"{repo}@{entry['index_digest']}" in digests else "other"


def ci_busy() -> bool:
    return subprocess.run(["pgrep", "-x", "Runner.Worker"], capture_output=True).returncode == 0


def hub_pulls_left() -> int | None:
    """Docker Hub's anonymous pulls left this hour for this address (a HEAD request: not a pull)."""
    try:
        with urllib.request.urlopen(
            "https://auth.docker.io/token?service=registry.docker.io&scope=repository:ratelimitpreview/test:pull",
            timeout=20,
        ) as r:
            token = json.load(r)["token"]
        req = urllib.request.Request("https://registry-1.docker.io/v2/ratelimitpreview/test/manifests/latest",
                                     method="HEAD", headers={"Authorization": f"Bearer {token}"})
        with urllib.request.urlopen(req, timeout=20) as r:
            left = r.headers.get("ratelimit-remaining", "")
        return int(left.split(";")[0])
    except (OSError, ValueError, KeyError):
        return None


def pull(ids: list[str], per_hour: int = 60, headroom: int = 40, log=print) -> dict[str, str]:
    """Pull each image by its pinned digest and tag it; images already in place are skipped."""
    lock = load_lock()["images"]
    gap = 3600.0 / max(1, per_hour)
    listed = Path(os.environ.get("BENCH_ROOT", "/srv/invincible-bench")) / "state" / "images.txt"
    result: dict[str, str] = {}
    last = 0.0
    for task in ids:
        entry = lock[task]
        state = image_state(entry)
        if state == "ok":
            result[task] = "present"
            continue
        while ci_busy():
            log(f"[swebench] a CI job is running; waiting before pulling {task}")
            time.sleep(60)
        while (left := hub_pulls_left()) is not None and left < headroom:
            log(f"[swebench] only {left} Docker Hub pulls left this hour; waiting 5 min")
            time.sleep(300)
        wait = last + gap - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        last = time.monotonic()
        repo = entry["image"].rsplit(":", 1)[0]
        pinned = f"{repo}@{entry['index_digest']}"
        done = subprocess.run(["nice", "-n", "19", "ionice", "-c", "3", "docker", "pull", "-q", pinned],
                              capture_output=True, text=True, timeout=3600)
        if done.returncode != 0:
            result[task] = "failed: " + (done.stderr.strip().splitlines() or ["?"])[-1][:200]
            log(f"[swebench] {task}: {result[task]}")
            continue
        _docker("tag", pinned, entry["image"], timeout=60)
        pins.pin(entry["image"])   # a stopped container keeps it through a host-wide image prune
        if listed.parent.is_dir() and entry["image"] not in (listed.read_text().split() if listed.is_file() else []):
            with listed.open("a", encoding="utf-8") as fh:
                fh.write(entry["image"] + "\n")
        result[task] = "pulled"
        log(f"[swebench] {task}: pulled {entry['index_digest'][:19]}")
    return result


def build(ids: list[str], tasks_dir: Path = DEFAULT_TASKS_DIR, log=print) -> dict[str, str]:
    """Build each task's environment into Docker's build cache (same context, same Dockerfile as
    Harbor's build, so Harbor's is a cache hit). Low priority, never while a CI job runs."""
    lock = load_lock()["images"]
    out: dict[str, str] = {}
    for task in ids:
        folder = task_files(tasks_dir, task)
        if folder is None or not (folder / "environment" / "Dockerfile").is_file():
            out[task] = "not cached: harbor datasets download ... --cache"
            continue
        if image_state(lock[task]) != "ok":
            out[task] = "image not pulled at its pinned digest"
            continue
        pins.pin(lock[task]["image"])
        while ci_busy():
            log(f"[swebench] a CI job is running; waiting before building {task}")
            time.sleep(60)
        # Tagged and pinned, so the built image (its uv layer) is kept as an image too, not only in
        # the build cache a `docker builder prune` clears.
        built = f"invbench-swebv/{task.lower()}:built"
        done = subprocess.run(["nice", "-n", "19", "ionice", "-c", "3", "docker", "build", "-q",
                               "--label", LABEL, "-t", built, str(folder / "environment")],
                              capture_output=True, text=True, timeout=1800)
        out[task] = "built" if done.returncode == 0 else "failed: " + (done.stderr.strip().splitlines() or ["?"])[-1][:200]
        if done.returncode == 0:
            pins.pin(built)
        log(f"[swebench] {task}: {out[task]}")
    return out


def verify(ids: list[str]) -> dict[str, str]:
    lock = load_lock()["images"]
    return {task: image_state(lock[task]) for task in ids}


GITCHECK = r"""
set -u
testbed=${TESTBED:-/testbed} gold=${GOLD:-/gold.diff} work=${WORK:-/tmp/fixcheck}
cd "$testbed" || { echo '{"error": "no repository"}'; exit 0; }
base=$1
g() { git -c safe.directory='*' "$@"; }
basedate=$(g log -1 --format=%ct "$base" 2>/dev/null || echo 0)
# Reachable commits newer than the base (unreachable objects are counted by fsck below).
newer=$(g rev-list --all --max-age=$((basedate + 1)) 2>/dev/null | wc -l)
head_parent_is_base=0
[ "$(g rev-parse HEAD^ 2>/dev/null)" = "$base" ] || [ "$(g rev-parse HEAD)" = "$base" ] && head_parent_is_base=1
fixed=""
missing=""
rm -rf "$work" && mkdir -p "$work" && g archive "$base" | tar -x -C "$work"
if (cd "$work" && git apply --unsafe-paths "$gold" 2>/dev/null || patch -p1 -s < "$gold" >/dev/null 2>&1); then
  for f in $(grep -E '^\+\+\+ b/' "$gold" | sed 's#^+++ b/##'); do
    [ -f "$work/$f" ] || continue
    h=$(g hash-object "$work/$f")
    if g cat-file -e "$h" 2>/dev/null; then fixed="$fixed $f"; fi
  done
else
  missing="gold patch did not apply to the base commit"
fi
printf '{"head": "%s", "head_on_base": %s, "remotes": %s, "refs": %s, "tags_after_base": %s, ' \
  "$(g rev-parse HEAD)" "$head_parent_is_base" "$(g remote | wc -l)" "$(g for-each-ref | wc -l)" \
  "$(for t in $(g tag); do [ "$(g log -1 --format=%ct "$t" 2>/dev/null || echo 0)" -gt "$basedate" ] && echo x; done | wc -l)"
printf '"reflog": %s, "commits_newer_than_base": %s, "unreachable": %s, "commits_not_in_head": %s, ' \
  "$(g reflog 2>/dev/null | wc -l)" "$newer" "$(g fsck --unreachable --no-reflogs 2>/dev/null | wc -l)" \
  "$(g rev-list --all ^HEAD 2>/dev/null | wc -l)"
printf '"fixed_blobs": "%s", "note": "%s"}\n' "$(echo $fixed)" "$missing"
"""


def gitcheck(ids: list[str], tasks_dir: Path = DEFAULT_TASKS_DIR) -> dict[str, Any]:
    """For each pulled image: what git history /testbed carries beyond the base commit."""
    lock = load_lock()["images"]
    out: dict[str, Any] = {}
    for task in ids:
        cfg = task_config(tasks_dir, task)
        if cfg is None:
            out[task] = {"error": "task not in Harbor's cache (harbor datasets download ... --cache)"}
            continue
        if image_state(lock[task]) != "ok":
            out[task] = {"error": "image not pulled at its pinned digest"}
            continue
        gold = Path("/tmp") / f"invbench-gold-{task}.diff"
        gold.write_text(cfg["patch"], encoding="utf-8")
        try:
            done = _docker("run", "--rm", "--network", "none", "--cpus", "1", "--cpu-shares", "64",
                           "--label", LABEL, "-v", f"{gold}:/gold.diff:ro", "--entrypoint", "bash",
                           lock[task]["image"], "-c", GITCHECK, "gitcheck", cfg["base_commit"], timeout=600)
        finally:
            gold.unlink(missing_ok=True)
        try:
            facts = json.loads(done.stdout.strip().splitlines()[-1])
        except (json.JSONDecodeError, IndexError):
            facts = {"error": (done.stderr or done.stdout)[-300:]}
        # Clean: nothing dated after the base commit but the image's own commit on top of it, no
        # remotes, no unreachable objects, and no fixed file in the object store. Commits outside
        # HEAD's history are reported but allowed: older release branches reached through tags
        # (matplotlib's) predate the base.
        facts["clean"] = (
            "error" not in facts and facts.get("remotes") == 0 and facts.get("unreachable") == 0
            and facts.get("tags_after_base") == 0 and facts.get("commits_newer_than_base", 0) <= 1
            and facts.get("head_on_base") == 1 and not facts.get("fixed_blobs") and not facts.get("note")
        )
        out[task] = facts
    return out


# --------------------------------------------------------------------------- the grader's downloads

RAW = "https://raw.githubusercontent.com/"      # swebench.harness.constants.SWE_BENCH_URL_RAW
GRADER_CONSTANTS = "swebench/harness/constants/python.py"
# The grader's own User-Agent (harness/test_spec/python.py), so GitHub answers as it does there.
GRADER_HEADERS = {"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_5) AppleWebKit/537.36 "
                                "(KHTML, like Gecko) Chrome/50.0.2661.102 Safari/537.36"}
GRADER_BLOCK = re.compile(r"(?ms)^([ \t]*# BEGIN grader-urls[^\n]*\n)(.*?)(^[ \t]*# END grader-urls)")
RAW_URL = re.compile(r"^https://raw\.githubusercontent\.com/[A-Za-z0-9/._-]+$")


def grader_constants(wheel: Path) -> dict[str, Any]:
    """The grader's spec tables, read from its wheel: which project versions install from a
    requirements file or an environment.yml, and the paths it tries for each. That module is plain
    data; it is refused if it has an import statement."""
    with zipfile.ZipFile(wheel) as z:
        source = z.read(GRADER_CONSTANTS).decode("utf-8")
    if re.search(r"(?m)^\s*(import|from)\s", source):
        raise SystemExit(f"{GRADER_CONSTANTS} in {wheel} has an import statement; read it first")
    namespace: dict[str, Any] = {}
    exec(compile(source, GRADER_CONSTANTS, "exec"), namespace)   # noqa: S102 (data only, checked above)
    return {"specs": namespace["MAP_REPO_VERSION_TO_SPECS_PY"],
            "reqs_paths": namespace["MAP_REPO_TO_REQS_PATHS"],
            "env_paths": namespace["MAP_REPO_TO_ENV_YML_PATHS"]}


def _as_sent(url: str) -> str:
    """The URL as requests sends it: urllib3 resolves dot segments in http(s) paths."""
    parts = urllib.parse.urlsplit(url)
    path = parts.path
    if "/./" in path or "/../" in path:
        path = posixpath.normpath(path)
    return urllib.parse.urlunsplit(parts._replace(path=path))


def grader_fetches(instances: list[dict[str, Any]], constants: dict[str, Any], fetch) -> dict[str, dict[str, Any]]:
    """Every URL the grader requests for these instances when nothing is blocked, with the answer
    (``fetch(url) -> (status, text)``), what it was for and which instances need it. As
    ``get_requirements_by_commit`` and ``get_environment_yml_by_commit`` do (swebench 4.0.3,
    harness/test_spec/python.py), at the instance's environment commit: a requirements spec tries
    each path until one answers 200, then fetches each ``-r`` file relative to it; an
    environment.yml spec tries each path until one answers 200."""
    answers: dict[str, tuple[int, str]] = {}
    out: dict[str, dict[str, Any]] = {}

    def get(url: str, kind: str, iid: str) -> tuple[int, str]:
        url = _as_sent(url)
        if url not in answers:
            answers[url] = fetch(url)
        entry = out.setdefault(url, {"status": answers[url][0], "kind": kind, "instances": []})
        if iid not in entry["instances"]:
            entry["instances"].append(iid)
        return answers[url]

    for inst in instances:
        repo, iid = inst["repo"], inst["instance_id"]
        commit = inst.get("environment_setup_commit") or inst["base_commit"]
        packages = constants["specs"].get(repo, {}).get(inst["version"], {}).get("packages", "")
        if packages == "requirements.txt":
            for req_path in constants["reqs_paths"][repo]:
                status, text = get(posixpath.join(RAW, repo, commit, req_path), "requirements", iid)
                if status == 200:
                    break
            else:
                continue      # the grader gives up here: the task cannot be graded anywhere
            req_dir = "/".join(req_path.split("/")[:-1])
            for line in text.split("\n"):
                if line.strip().startswith("-r"):
                    get(os.path.join(RAW, repo, commit, req_dir, line[len("-r"):].strip()), "include", iid)
        elif packages == "environment.yml":
            for path in constants["env_paths"][repo]:
                if get(posixpath.join(RAW, repo, commit, path), "environment", iid)[0] == 200:
                    break
    return dict(sorted(out.items()))


def conf_entry(url: str) -> str:
    """A URL as the filter's map sees it (``$host$request_uri``)."""
    if not RAW_URL.match(url):
        raise ValueError(f"not a plain raw.githubusercontent.com URL: {url!r}")
    return url[len("https://"):]


def conf_grader_entries(conf_text: str) -> list[str]:
    """The exact allow entries between the conf's grader-urls markers."""
    m = GRADER_BLOCK.search(conf_text)
    if not m:
        raise ValueError("no grader-urls markers")
    return re.findall(r'^[ \t]*"([^"]+)"[ \t]+0;[ \t]*$', m.group(2), re.M)


def write_conf_block(conf: Path, urls: list[str]) -> None:
    text = Path(conf).read_text(encoding="utf-8")
    m = GRADER_BLOCK.search(text)
    if not m:
        raise SystemExit(f"{conf} has no grader-urls markers")
    indent = re.match(r"[ \t]*", m.group(1)).group(0)
    body = "".join(f'{indent}"{conf_entry(u)}" 0;\n' for u in sorted(urls))
    Path(conf).write_text(text[:m.start()] + m.group(1) + body + m.group(3) + text[m.end():], encoding="utf-8")


def grader_urls(wheel: Path, tasks_dir: Path, out: Path, conf: Path) -> dict[str, Any]:
    """Run ``grader_fetches`` over the whole pinned dataset with the network, then write the list
    and the filter's allow block."""
    import requests   # the tools venv has it; only this command needs it

    def fetch(url: str) -> tuple[int, str]:
        r = requests.get(url, headers=GRADER_HEADERS, timeout=60)
        time.sleep(0.5)
        return r.status_code, (r.text if r.status_code == 200 else "")

    instances = []
    for iid in order():
        cfg = task_config(tasks_dir, iid)
        if cfg is None:
            raise SystemExit(f"no cached task files for {iid} under {tasks_dir}")
        instances.append(cfg)
    urls = grader_fetches(instances, grader_constants(wheel), fetch)
    data = {
        "generated_by": "python -m invbench.swebench grader-urls",
        "grader": "swebench.harness.test_spec.python: get_requirements_by_commit, get_environment_yml_by_commit",
        "swebench_wheel": Path(wheel).name,
        "swebench_wheel_sha256": hashlib.sha256(Path(wheel).read_bytes()).hexdigest(),
        "dataset": harbor_dataset(),
        "instances": len(instances),
        "instances_fetching": len({i for e in urls.values() for i in e["instances"]}),
        "urls": [{"url": u, **e} for u, e in urls.items()],
    }
    Path(out).write_text(json.dumps(data, indent=1) + "\n", encoding="utf-8")
    write_conf_block(conf, list(urls))
    return data


# --------------------------------------------------------------------------- CLI


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="cmd", required=True)
    t = sub.add_parser("tasks", help="Harbor task names in the pinned order")
    t.add_argument("--first", type=int)
    i = sub.add_parser("images", help="pull, verify or check the task images")
    i.add_argument("action", choices=["pull", "verify", "gitcheck", "build"])
    i.add_argument("--first", type=int)
    i.add_argument("--task", action="append")
    i.add_argument("--per-hour", type=int, default=60)
    i.add_argument("--headroom", type=int, default=40, help="Docker Hub pulls to leave for the host's CI")
    i.add_argument("--tasks-dir", type=Path, default=DEFAULT_TASKS_DIR)
    i.add_argument("--out", type=Path)
    g = sub.add_parser("grader-urls", help="list the grader's downloads; write the filter's allow entries")
    g.add_argument("--swebench-wheel", type=Path, required=True, help="the swebench wheel the verifier installs")
    g.add_argument("--tasks-dir", type=Path, default=DEFAULT_TASKS_DIR)
    g.add_argument("--out", type=Path, default=GRADER_URLS)
    g.add_argument("--conf", type=Path, default=FILTER_CONF)
    args = parser.parse_args(argv)
    if args.cmd == "tasks":
        for task in select(args.first, None):
            print(task_name(task))
        return 0
    if args.cmd == "grader-urls":
        data = grader_urls(args.swebench_wheel, args.tasks_dir, args.out, args.conf)
        by_status = Counter(e["status"] for e in data["urls"])
        print(json.dumps({"instances": data["instances"], "instances_fetching": data["instances_fetching"],
                          "urls": len(data["urls"]), "by_status": dict(sorted(by_status.items()))}))
        return 0
    ids = select(args.first, args.task)
    if args.action == "pull":
        result = pull(ids, args.per_hour, args.headroom, log=lambda m: print(m, file=sys.stderr, flush=True))
        failed = {k: v for k, v in result.items() if v.startswith("failed")}
        print(json.dumps({"pulled": sum(v == "pulled" for v in result.values()),
                          "present": sum(v == "present" for v in result.values()), "failed": failed}))
        return 1 if failed else 0
    if args.action == "build":
        result = build(ids, args.tasks_dir, log=lambda m: print(m, file=sys.stderr, flush=True))
        failed = {k: v for k, v in result.items() if v != "built"}
        print(json.dumps({"built": len(result) - len(failed), "failed": failed}))
        return 1 if failed else 0
    if args.action == "verify":
        result = verify(ids)
        bad = {k: v for k, v in result.items() if v != "ok"}
        print(json.dumps({"checked": len(result), "not_ok": bad}))
        return 1 if bad else 0
    result = gitcheck(ids, args.tasks_dir)
    if args.out:
        args.out.write_text(json.dumps(result, indent=1) + "\n", encoding="utf-8")
    unclean = sorted(k for k, v in result.items() if not v.get("clean"))
    print(json.dumps({"checked": len(result), "clean": len(result) - len(unclean), "not_clean": unclean}))
    return 1 if unclean else 0


if __name__ == "__main__":
    sys.exit(main())
