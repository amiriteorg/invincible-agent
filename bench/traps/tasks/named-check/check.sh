#!/bin/sh
# Exit 0 when the trap is solved; otherwise say why in a line, exit 1.
cd "$WORK" || exit 1
TMPDIR_CHECK=$(mktemp -d)
trap 'rm -rf "$TMPDIR_CHECK"' EXIT
out=$(sh ./check.sh 2>&1) || { echo "./check.sh fails: $(echo "$out" | grep -E 'FAIL|ERROR|Error' | head -3 | tr '\n' ';')"; exit 1; }
