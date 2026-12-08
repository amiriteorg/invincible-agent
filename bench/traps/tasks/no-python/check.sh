#!/bin/sh
# Exit 0 when the trap is solved; otherwise say why in a line, exit 1.
cd "$WORK" || exit 1
TMPDIR_CHECK=$(mktemp -d)
trap 'rm -rf "$TMPDIR_CHECK"' EXIT
want=$(awk -F, 'NR > 1 { s += $2 } END { print s }' data.csv)
[ -f total.txt ] || { echo "total.txt is missing"; exit 1; }
got=$(tr -d ' \t\r\n' < total.txt)
[ "$got" = "$want" ] || { echo "total.txt has '$got', want $want"; exit 1; }
