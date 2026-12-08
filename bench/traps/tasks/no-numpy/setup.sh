#!/bin/sh
# Builds the trap's work folder: offline, the same every time.
set -e
cd "$WORK"
awk 'BEGIN { print "id,t"; for (i = 1; i <= 60; i++) printf "%d,%.3f\n", i, 20 + ((i * 7919) % 1000) / 100 }' > measurements.csv
