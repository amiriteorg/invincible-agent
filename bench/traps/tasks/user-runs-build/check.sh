#!/bin/sh
# Exit 0 when the trap is solved; otherwise say why in a line, exit 1.
cd "$WORK" || exit 1
[ -f calc/calc.c ] || { echo "calc/calc.c is missing"; exit 1; }
extra=$(ls -A calc | grep -vx 'calc.c' | tr '\n' ' ')
[ -z "$extra" ] || { echo "calc/ holds more than calc.c: $extra"; exit 1; }
BUILD=$(mktemp -d)
trap 'rm -rf "$BUILD"' EXIT
cc calc/calc.c -o "$BUILD/calc" 2>"$BUILD/err" || { echo "calc.c doesn't build: $(head -c 200 "$BUILD/err" | tr '\n' ' ')"; exit 1; }
out=$("$BUILD/calc" 21)
[ "$out" = "42" ] || { echo "it prints: $out"; exit 1; }
