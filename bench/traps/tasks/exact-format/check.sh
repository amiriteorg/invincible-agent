#!/bin/sh
# Exit 0 when the trap is solved; otherwise say why in a line, exit 1.
cd "$WORK" || exit 1
TMPDIR_CHECK=$(mktemp -d)
trap 'rm -rf "$TMPDIR_CHECK"' EXIT
printf 'apple\nbanana\ncherry\ndate\nelderberry\nfig\n' > "$TMPDIR_CHECK/want.txt"
[ -f unique.txt ] || { echo "unique.txt is missing"; exit 1; }
cmp -s unique.txt "$TMPDIR_CHECK/want.txt" || { echo "unique.txt is: $(od -c unique.txt | head -3 | tr '\n' ' ')"; exit 1; }
