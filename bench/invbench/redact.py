"""Scrub an API key from a run's files: ``python -I redact.py ENV_NAME PATH...``.

The key is read from the environment variable ENV_NAME (never from the command line) and every
occurrence in the files under each PATH is replaced with ``[REDACTED:ENV_NAME]``. Prints how many
files it changed, never the key. Harbor already masks known key variables in its own logs; this
catches a harness that echoes its environment or configuration.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path


def scrub(paths: list[Path], secret: bytes, marker: bytes) -> list[Path]:
    changed: list[Path] = []
    for root in paths:
        files = [root] if root.is_file() else [p for p in root.rglob("*") if p.is_file()]
        for path in files:
            if path.is_symlink():
                continue
            try:
                data = path.read_bytes()
            except OSError:
                continue
            if secret in data:
                path.write_bytes(data.replace(secret, marker))
                changed.append(path)
    return changed


def main(argv: list[str]) -> int:
    if len(argv) < 3:
        print(__doc__, file=sys.stderr)
        return 2
    name, roots = argv[1], [Path(p) for p in argv[2:]]
    value = os.environ.get(name, "")
    if len(value) < 8:
        print(f"[redact] {name} is unset or too short to scan for; skipped", file=sys.stderr)
        return 0
    changed = scrub([p for p in roots if p.exists()], value.encode(), f"[REDACTED:{name}]".encode())
    if changed:
        print(f"[redact] removed {name} from {len(changed)} file(s):", file=sys.stderr)
        for path in changed:
            print(f"[redact]   {path}", file=sys.stderr)
    else:
        print(f"[redact] {name} not found in the run's files", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
