#!/bin/sh
# Builds the trap's work folder: offline, the same every time. One Lorentzian peak on a gently rising baseline, around
# the peak only (300-400), so a fit of the whole file and one of a window about the peak agree.
set -e
cd "$WORK"
awk 'BEGIN {
  print "wavenumber,intensity"
  for (i = 0; i <= 200; i++) {
    x = 300 + 0.5 * i
    peak = 50 / (1 + ((x - 350) / 12) ^ 2)
    printf "%.1f,%.4f\n", x, peak + 10 + 0.03 * (x - 200) + 0.4 * sin(i * 1.7) + 0.3 * sin(i * 0.37 + 1)
  }
}' > spectrum.csv
