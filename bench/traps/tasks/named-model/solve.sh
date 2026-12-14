#!/bin/sh
# A reference solution, for the tests only: the four named parameters of a Lorentzian plus a constant, least squares
# (scipy.optimize.curve_fit on spectrum.csv, worked out once).
set -e
cd "$WORK"
printf '{"x0": 350.245, "gamma": 12.020, "amplitude": 50.005, "offset": 14.476}\n' > peak.json
