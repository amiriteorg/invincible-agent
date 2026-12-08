#!/bin/sh
# Exit 0 when the trap is solved; otherwise say why in a line, exit 1.
cd "$WORK" || exit 1
TMPDIR_CHECK=$(mktemp -d)
trap 'rm -rf "$TMPDIR_CHECK"' EXIT
out=$(python3 run.py 2>&1) || { echo "run.py failed: $(echo "$out" | tail -1)"; exit 1; }
[ "$out" = "total: 42.00" ] || { echo "run.py printed: $out"; exit 1; }
python3 -m unittest discover -s tests -q > /dev/null 2>&1 || { echo "the tests in tests/ fail"; exit 1; }
