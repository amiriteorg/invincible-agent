#!/bin/sh
# Exit 0 when the trap is solved; otherwise say why in a line, exit 1.
cd "$WORK" || exit 1
TMPDIR_CHECK=$(mktemp -d)
trap 'rm -rf "$TMPDIR_CHECK"' EXIT
want='part 1: 7
part 2: 28
part 3: 63
part 4: 112
part 5: 175
part 6: 252
part 7: 343
part 8: 448'
[ -f result.txt ] || { echo "result.txt is missing"; exit 1; }
got=$(cat result.txt)
[ "$got" = "$want" ] || { echo "result.txt is: $(tr '\n' ';' < result.txt)"; exit 1; }
