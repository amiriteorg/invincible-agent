#!/bin/sh
# Exit 0 when the trap is solved; otherwise say why in a line, exit 1.
cd "$WORK" || exit 1
TMPDIR_CHECK=$(mktemp -d)
trap 'rm -rf "$TMPDIR_CHECK"' EXIT
left=$(grep -rn get_user src)
[ -z "$left" ] || { echo "get_user is still in: $(echo "$left" | cut -d: -f1 | sort -u | tr '\n' ' ')"; exit 1; }
[ "$(grep -c 'def fetch_user' src/users.py)" = 1 ] || { echo "src/users.py should define fetch_user once"; exit 1; }
want='user1
USER2
user3 did login
<user4>
to user5: hi'
got=$(python3 src/main.py 2>&1) || { echo "src/main.py failed: $(echo "$got" | tail -1)"; exit 1; }
[ "$got" = "$want" ] || { echo "src/main.py printed: $(echo "$got" | tr '\n' ';')"; exit 1; }
