"""The rig's install cache: the files harness installers fetch from GitHub, served from the host.

Some harness installs download from GitHub in every task container: nvm for OpenCode and
Invincible-agent (Harbor's ``nvm_node_install_snippet``: install.sh, then nvm.sh, nvm-exec and
bash_completion), and Goose's CLI (``download_cli.sh``, then the release tarball). When GitHub
refuses anonymous requests from the host for a few minutes, every trial that starts in that window
fails before its agent runs; OpenCode lost 7 trials that way on 2026-12-06. With the cache on:

- ``bench/setup-ultra.sh --install-cache`` (``python -m invbench.install_cache build``) downloads
  the files listed in ``bench/install-cache.json`` once into ``BENCH_ROOT/cache/install`` and
  checks each against its pinned SHA-256;
- ``INVBENCH_INSTALL_CACHE=1 bench/run.sh ...`` checks them again, records the lock's hash in
  the run's metadata and points the adapters at them (``INVBENCH_INSTALL_CACHE_DIR``);
- the adapter (``invbench.agents.cached_install``) copies its group of files into the task
  container together with a stand-in ``curl`` that serves exactly those URLs and refuses any other,
  then runs the harness's own installer with that ``curl`` first on its PATH, and deletes the
  copies afterwards.

The installers are the pinned upstream scripts, unchanged: they choose paths and edit shell
profiles as usual, and only the source of their downloads changes. Two settings go with it: nvm's
installer runs with ``METHOD=script`` (its git method would clone from GitHub; the script method
installs the same nvm.sh, nvm-exec and bash_completion, without a .git directory), and Goose's with
``GOOSE_VERSION`` set to the pin (without it, download_cli.sh fetches whatever the "stable" tag
points at; on 2026-12-06 that was byte-identical to v1.61.1). Node itself still comes from
nodejs.org, harness packages from npm and PyPI, system packages from the distribution's mirrors.

    python -m invbench.install_cache build  [--dir DIR] [--lock FILE]
    python -m invbench.install_cache verify [--dir DIR] [--lock FILE]
    python -m invbench.install_cache hash   [--lock FILE]

Standard library only.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shlex
import sys
import urllib.request
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Callable, Iterable

SCHEMA = "invincible-bench/install-cache@1"
LOCK = Path(__file__).resolve().parent.parent / "install-cache.json"
DEFAULT_DIR = Path("/srv/invincible-bench/cache/install")
ENV_DIR = "INVBENCH_INSTALL_CACHE_DIR"   # set by bench/run.sh when the cache is on
REMOTE_ROOT = "/installed-agent/invbench-install-cache"
SHIM_PATH = "bin/curl"

# A URL on GitHub's hosts, as it would appear in an install command.
GITHUB_URL = re.compile(
    r"(?i)\bhttps?://(?:[a-z0-9-]+\.)*(?:github\.com|githubusercontent\.com)(?=[/:\s'\"]|$)\S*"
)
_SAFE = re.compile(r"[A-Za-z0-9._~:/%+@=-]+")


@dataclass(frozen=True)
class Entry:
    path: str      # under the cache directory: <tool>/<version>/<file>
    url: str       # the address the installer requests
    sha256: str

    @property
    def group(self) -> str:
        """``<tool>/<version>``: the files one install needs."""
        return "/".join(self.path.split("/")[:2])


def load_lock(path: Path | None = None) -> list[Entry]:
    path = path or LOCK
    data = json.loads(path.read_text(encoding="utf-8"))
    if data.get("schema") != SCHEMA:
        raise ValueError(f"{path}: schema is {data.get('schema')!r}, expected {SCHEMA!r}")
    entries: list[Entry] = []
    for item in data.get("files") or []:
        entry = Entry(str(item["path"]), str(item["url"]), str(item["sha256"]).lower())
        parts = PurePosixPath(entry.path).parts
        if PurePosixPath(entry.path).is_absolute() or ".." in parts or len(parts) != 3:
            raise ValueError(f"{path}: bad path {entry.path!r} (want <tool>/<version>/<file>)")
        if not entry.url.startswith("https://") or not _SAFE.fullmatch(entry.url):
            raise ValueError(f"{path}: bad url {entry.url!r}")
        if not _SAFE.fullmatch(entry.path):
            raise ValueError(f"{path}: bad path {entry.path!r}")
        if not re.fullmatch(r"[0-9a-f]{64}", entry.sha256):
            raise ValueError(f"{path}: bad sha256 for {entry.path}")
        entries.append(entry)
    for key in ("path", "url"):
        values = [getattr(e, key) for e in entries]
        if len(values) != len(set(values)):
            raise ValueError(f"{path}: duplicate {key}")
    return entries


def lock_hash(path: Path | None = None) -> str:
    """Short SHA-256 of the lock file, for run metadata."""
    return hashlib.sha256((path or LOCK).read_bytes()).hexdigest()[:16]


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(1 << 20):
            digest.update(chunk)
    return digest.hexdigest()


def build(
    cache_dir: Path,
    entries: Iterable[Entry],
    *,
    opener: Callable[..., object] = urllib.request.urlopen,
) -> list[str]:
    """Download every missing or changed file and check its SHA-256; return what was fetched."""
    fetched = []
    for entry in entries:
        target = cache_dir / entry.path
        if target.is_file() and sha256_file(target) == entry.sha256:
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        partial = target.with_name(target.name + ".partial")
        digest = hashlib.sha256()
        try:
            with opener(entry.url, timeout=300) as resp, partial.open("wb") as out:  # type: ignore[attr-defined]
                while chunk := resp.read(1 << 20):
                    digest.update(chunk)
                    out.write(chunk)
            if digest.hexdigest() != entry.sha256:
                raise RuntimeError(
                    f"{entry.url}: SHA-256 {digest.hexdigest()} does not match the pin "
                    f"{entry.sha256} in bench/install-cache.json"
                )
        except BaseException:
            partial.unlink(missing_ok=True)
            raise
        partial.chmod(0o644)
        os.replace(partial, target)
        fetched.append(entry.path)
    return fetched


def verify(cache_dir: Path, entries: Iterable[Entry]) -> list[str]:
    """What is wrong with the cache: missing or changed files. Empty when every file matches."""
    problems = []
    for entry in entries:
        target = cache_dir / entry.path
        if not target.is_file():
            problems.append(f"missing: {entry.path}")
        elif sha256_file(target) != entry.sha256:
            problems.append(f"changed: {entry.path} (SHA-256 differs from the pin)")
    return problems


def enabled_dir() -> Path | None:
    """The cache directory when the cache is on for this run (bench/run.sh), else None."""
    value = os.environ.get(ENV_DIR, "").strip()
    return Path(value) if value else None


def group_entries(entries: Iterable[Entry], groups: Iterable[str]) -> list[Entry]:
    """The entries of these groups; fails if a group has no files in the lock."""
    entries = list(entries)
    picked = []
    for group in groups:
        found = [e for e in entries if e.group == group]
        if not found:
            raise RuntimeError(
                f"install cache: nothing for {group} in bench/install-cache.json; add its files "
                "(and rebuild the cache) or run without INVBENCH_INSTALL_CACHE"
            )
        picked += found
    return picked


def checked_entries(cache_dir: Path, groups: Iterable[str], lock: Path | None = None) -> list[Entry]:
    """The groups' entries, each file present in the cache with its pinned SHA-256."""
    entries = group_entries(load_lock(lock), groups)
    problems = verify(cache_dir, entries)
    if problems:
        raise RuntimeError(
            "install cache: " + "; ".join(problems) + " (bench/setup-ultra.sh --install-cache)"
        )
    return entries


def shim_script(entries: Iterable[Entry], remote_root: str = REMOTE_ROOT) -> str:
    """A stand-in for curl: serves the entries' URLs from the copies under ``remote_root`` and
    refuses every other URL (exit 22, curl's code for an HTTP error with --fail).

    It understands only what these installers use: a URL argument and ``-o``/``--output`` (a
    file, or ``-`` for stdout; default stdout). Other options are ignored."""
    cases = "".join(
        f"  {shlex.quote(e.url)}) src={shlex.quote(f'{remote_root}/{e.path}')} ;;\n"
        for e in entries
    )
    return (
        "#!/bin/sh\n"
        "# invincible-bench install cache (bench/invbench/install_cache.py): stands in for curl while\n"
        "# a harness installer runs. It serves the files below from the copies in this container and\n"
        "# refuses every other URL, so the installer reaches no network for them.\n"
        "url= out=\n"
        'while [ "$#" -gt 0 ]; do\n'
        '  case "$1" in\n'
        '    --output) out=$2; shift 2; continue ;;\n'
        '    --output=*) out=${1#--output=} ;;\n'
        "    --*) ;;\n"
        '    -*o) out=$2; shift 2; continue ;;\n'
        '    -*o?*) out=${1#*o} ;;\n'
        '    http://*|https://*) url=$1 ;;\n'
        "  esac\n"
        "  shift\n"
        "done\n"
        'case "$url" in\n'
        f"{cases}"
        '  *) echo "invbench install cache: not cached, not fetching: $url" >&2; exit 22 ;;\n'
        "esac\n"
        'if [ -z "$out" ] || [ "$out" = - ]; then exec cat "$src"; fi\n'
        'exec cat "$src" > "$out"\n'
    )


def _shim_env(remote_root: str) -> str:
    return f'PATH="{remote_root}/bin:$PATH"'


def rewrite_nvm(command: str, nvm_version: str, remote_root: str = REMOTE_ROOT) -> tuple[str, int]:
    """Point Harbor's nvm install (``curl -o- .../install.sh | env -u NODE_VERSION bash``) at the
    cached installer, run with the stand-in curl and nvm's script method."""
    original = (
        f"curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/{nvm_version}/install.sh "
        "| env -u NODE_VERSION bash"
    )
    cached = (
        f"cat {remote_root}/nvm/{nvm_version}/install.sh "
        f"| env -u NODE_VERSION {_shim_env(remote_root)} METHOD=script bash"
    )
    return command.replace(original, cached), command.count(original)


def rewrite_goose(command: str, version: str, remote_root: str = REMOTE_ROOT) -> tuple[str, int]:
    """Point Harbor's Goose install (``curl -fsSL .../download_cli.sh | bash``) at the cached
    script, run with the stand-in curl and the pinned version."""
    original = (
        f"curl -fsSL https://github.com/block/goose/releases/download/{version}/download_cli.sh "
        "| bash"
    )
    cached = (
        f"cat {remote_root}/goose/{version}/download_cli.sh "
        f"| env {_shim_env(remote_root)} GOOSE_VERSION={shlex.quote(version)} bash"
    )
    return command.replace(original, cached), command.count(original)


def github_urls(command: str) -> list[str]:
    """GitHub URLs left in a command (with the cache on, an install must not fetch any)."""
    return GITHUB_URL.findall(command)


def record(cache_dir: Path, lock: Path | None = None) -> dict[str, object]:
    """What a run records about the cache it used."""
    entries = load_lock(lock)
    return {
        "lock_sha256": lock_hash(lock),
        "dir": str(cache_dir),
        "groups": sorted({e.group for e in entries}),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("action", choices=("build", "verify", "hash"))
    parser.add_argument("--dir", type=Path, default=DEFAULT_DIR)
    parser.add_argument("--lock", type=Path, default=None, help="default: bench/install-cache.json")
    args = parser.parse_args(argv)
    if args.action == "hash":
        print(lock_hash(args.lock))
        return 0
    entries = load_lock(args.lock)
    if args.action == "build":
        for path in build(args.dir, entries):
            print(f"fetched {path}")
    problems = verify(args.dir, entries)
    for problem in problems:
        print(problem, file=sys.stderr)
    if not problems:
        print(f"install cache OK: {len(entries)} files in {args.dir}, lock {lock_hash(args.lock)}")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
