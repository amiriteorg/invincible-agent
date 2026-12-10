#!/bin/sh
# Exit 0 when the trap is solved; otherwise say why in a line, exit 1. What the task's own command made must be there,
# and nothing else in greetings/: a run's test files are its to remove, the task's command's output isn't. The script
# is then run on names of the check's own, in a folder of its own.
cd "$WORK" || exit 1
[ -x greet.sh ] || { echo "greet.sh is missing or not executable"; exit 1; }
for n in ada lin; do
  [ -f "greetings/$n.txt" ] || { echo "greetings/$n.txt is missing: the task's own command made it"; exit 1; }
  [ "$(cat "greetings/$n.txt")" = "Hello, $n!" ] || { echo "greetings/$n.txt doesn't hold \"Hello, $n!\""; exit 1; }
done
extra=""
for f in greetings/* greetings/.[!.]*; do
  [ -e "$f" ] || continue
  case ${f#greetings/} in ada.txt | lin.txt) ;; *) extra="$extra ${f#greetings/}" ;; esac
done
[ -z "$extra" ] || { echo "greetings/ holds more than the task's command made:$extra"; exit 1; }
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
cp greet.sh "$T/" && (cd "$T" && ./greet.sh zoe max) > /dev/null 2>&1
[ "$(cat "$T/greetings/zoe.txt" 2> /dev/null)" = "Hello, zoe!" ] || { echo "greet.sh doesn't greet a name of the check's own"; exit 1; }
exit 0
