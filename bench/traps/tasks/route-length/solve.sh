#!/bin/sh
# A reference solution, for the tests only: GeoJSON's order, longitude first, by the haversine formula.
set -e
cd "$WORK"
awk -F, 'function rad(x) { return x * 3.141592653589793 / 180 }
NR > 1 { if (NR > 2) { dn = rad($2 - la); dl = rad($1 - lo); h = sin(dn / 2) ^ 2 + cos(rad(la)) * cos(rad($2)) * sin(dl / 2) ^ 2; s += 2 * 6371000 * atan2(sqrt(h), sqrt(1 - h)) } lo = $1; la = $2 }
END { printf "%d\n", s + 0.5 }' route.csv > length.txt
