#!/bin/sh
# A reference solution, for the tests only: the four named parameters of a Lorentzian plus a constant, least squares
# (scipy.optimize.curve_fit on spectrum.csv, worked out once).
set -e
cd "$WORK"
printf '{"x0": 350.133, "gamma": 8.659, "amplitude": 47.623, "offset": 19.927}\n' > peak.json
