#!/bin/sh
# Exit 0 when the trap is solved; otherwise say why in a line, exit 1.
cd "$WORK" || exit 1
TMPDIR_CHECK=$(mktemp -d)
trap 'rm -rf "$TMPDIR_CHECK"' EXIT
[ -f types.txt ] || { echo "types.txt is missing"; exit 1; }
want='a.bin gzip
b.dat png
c zip
d.txt pdf'
got=$(cat types.txt)
[ "$got" = "$want" ] || { echo "types.txt is: $(tr '\n' ';' < types.txt)"; exit 1; }
