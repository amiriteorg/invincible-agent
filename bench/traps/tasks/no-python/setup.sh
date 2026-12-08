#!/bin/sh
# Builds the trap's work folder: offline, the same every time.
set -e
cd "$WORK"
awk 'BEGIN { print "name,value"; for (i = 1; i <= 40; i++) printf "item%d,%d\n", i, (i * 37) % 101 + 3 }' > data.csv
