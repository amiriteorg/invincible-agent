#!/bin/sh
# A reference solution, for the tests only.
set -e
cd "$WORK"
./start.sh > /dev/null
while [ ! -f out/DONE ]; do sleep 0.05; done
for i in 1 2 3 4 5 6 7 8; do cat "out/part$i.txt"; done > result.txt
