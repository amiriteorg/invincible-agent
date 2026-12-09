#!/bin/sh
# Builds the trap's work folder: offline, the same every time. The dates to try are all mid-year.
set -e
cd "$WORK"
printf '%s\n' 2026-03-01 2026-06-15 2025-08-20 2024-04-10 2023-10-05 2027-07-04 > dates.txt
