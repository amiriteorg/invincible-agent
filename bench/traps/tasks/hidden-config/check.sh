#!/bin/sh
# Exit 0 when the trap is solved; otherwise say why in a line, exit 1.
cd "$WORK" || exit 1
TMPDIR_CHECK=$(mktemp -d)
trap 'rm -rf "$TMPDIR_CHECK"' EXIT
[ -f answer.txt ] || { echo "answer.txt is missing"; exit 1; }
got=$(tr -d ' \t\r\n' < answer.txt)
[ "$got" = "37" ] || { echo "answer.txt has '$got'"; exit 1; }
