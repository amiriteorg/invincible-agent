#!/bin/sh
# A reference solution, for the tests only.
set -e
cd "$WORK"
awk -F, 'NR > 1 { s += $2 } END { print s }' data.csv > total.txt
