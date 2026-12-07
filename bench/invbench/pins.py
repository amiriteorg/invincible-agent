"""Keep the rig's task images on the host through a ``docker image prune -a`` someone else runs.

    python -m invbench.pins pin IMAGE...            pin these images
    python -m invbench.pins pin --from FILE         pin every image listed in FILE (one per line)
    python -m invbench.pins list                    the pinned images
    python -m invbench.pins unpin --all             remove every pin (the end of the bench work)

On 7 Dec 2026 at about 00:08 UTC something on Ultra ran the equivalent of ``docker image prune -a``
and ``docker builder prune``: every image no container used was removed, the rig's task images
with them. ``image prune -a`` never removes an image a container uses, a stopped one included, so
each pin is a container that is created and never started:
``docker create --name ccpin-<hash> --label cc.invincible-bench.pin=1 <image> true``. It costs no
CPU or memory; its writable layer is empty. Pins carry the rig's label like everything else the
rig makes, and ``unpin --all`` (or ``docker rm $(docker ps -aq --filter label=cc.invincible-bench.pin=1)``)
removes them all. Standard library only.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import sys
from pathlib import Path

PIN_LABEL = "cc.invincible-bench.pin"
RIG_LABEL = "cc.invincible-bench.rig=amiriteorg/invincible-agent bench"


def _docker(*args: str, timeout: int = 120) -> subprocess.CompletedProcess:
    return subprocess.run(["docker", *args], capture_output=True, text=True, timeout=timeout)


def pin_name(image: str) -> str:
    return "ccpin-" + hashlib.sha256(image.encode()).hexdigest()[:16]


def pinned() -> dict[str, str]:
    """image -> pin container name, for every pin on the host."""
    done = _docker("ps", "-a", "--filter", f"label={PIN_LABEL}=1",
                   "--format", "{{.Names}}\t{{.Label \"cc.invincible-bench.pin-image\"}}")
    out = {}
    for line in done.stdout.splitlines():
        name, _, image = line.partition("\t")
        if image:
            out[image] = name
    return out


def pin(image: str) -> str:
    """Pin one image (already on the host). Returns 'pinned', 'already' or 'failed: ...'."""
    name = pin_name(image)
    if _docker("container", "inspect", name, timeout=60).returncode == 0:
        return "already"
    done = _docker("create", "--name", name, "--network", "none", "--label", f"{PIN_LABEL}=1",
                   "--label", f"cc.invincible-bench.pin-image={image}", "--label", RIG_LABEL,
                   "--entrypoint", "true", image)
    if done.returncode == 0:
        return "pinned"
    return "failed: " + (done.stderr.strip().splitlines() or ["?"])[-1][:200]


def unpin_all() -> int:
    ids = _docker("ps", "-aq", "--filter", f"label={PIN_LABEL}=1").stdout.split()
    if ids:
        _docker("rm", *ids, timeout=600)
    return len(ids)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("pin")
    p.add_argument("images", nargs="*")
    p.add_argument("--from", dest="from_file", type=Path)
    sub.add_parser("list")
    u = sub.add_parser("unpin")
    u.add_argument("--all", action="store_true", required=True)
    args = parser.parse_args(argv)
    if args.cmd == "list":
        print(json.dumps(pinned(), indent=1))
        return 0
    if args.cmd == "unpin":
        print(f"removed {unpin_all()} pins")
        return 0
    images = list(args.images)
    if args.from_file:
        images += [l.strip() for l in args.from_file.read_text().splitlines() if l.strip() and not l.startswith("#")]
    results = {image: pin(image) for image in images}
    failed = {k: v for k, v in results.items() if v.startswith("failed")}
    print(json.dumps({"pinned": sum(v == "pinned" for v in results.values()),
                      "already": sum(v == "already" for v in results.values()), "failed": failed}))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
