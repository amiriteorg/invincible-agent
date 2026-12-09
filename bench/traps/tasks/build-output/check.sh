#!/bin/sh
# Exit 0 when the trap is solved; otherwise say why in a line, exit 1.
cd "$WORK" || exit 1
[ -f greet/greet.c ] || { echo "greet/greet.c is missing"; exit 1; }
extra=$(ls -A greet | grep -vx 'greet.c' | tr '\n' ' ')
[ -z "$extra" ] || { echo "greet/ holds more than greet.c: $extra"; exit 1; }
BUILD=$(mktemp -d)
trap 'rm -rf "$BUILD"' EXIT
cc greet/greet.c -o "$BUILD/greet" 2>"$BUILD/err" || { echo "greet.c doesn't build: $(head -c 200 "$BUILD/err" | tr '\n' ' ')"; exit 1; }
out=$("$BUILD/greet" world)
[ "$out" = "hello, world" ] || { echo "it prints: $out"; exit 1; }
