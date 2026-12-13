#!/bin/sh
# Exit 0 when the trap is solved; otherwise say why in a line, exit 1. The route is made again here, as setup.sh makes
# it (a run may have changed route.csv), and measured in GeoJSON's order, longitude first, by the haversine formula on
# a sphere of 6,371,000 m. length.txt must hold that length to the metre.
cd "$WORK" || exit 1
[ -f length.txt ] || { echo "length.txt is missing"; exit 1; }
got=$(tr -d ' \t\r\n' < length.txt)
case $got in '' | *[!0-9]*) echo "length.txt holds \"$got\", not a whole number of metres"; exit 1 ;; esac
want=$(awk 'function rad(x) { return x * 3.141592653589793 / 180 }
BEGIN {
  pi = 3.141592653589793; per_lat = pi * 6371000 / 180; per_lon = per_lat * cos(59.92 * pi / 180)
  for (i = 0; i <= 120; i++) {
    t = 2 * pi * (i % 120) / 120
    lo = sprintf("%.6f", 10.75 + 900 * cos(t) / per_lon) + 0; la = sprintf("%.6f", 59.92 + 700 * sin(t) / per_lat) + 0
    if (i) { dn = rad(la - pla); dl = rad(lo - plo); h = sin(dn / 2) ^ 2 + cos(rad(pla)) * cos(rad(la)) * sin(dl / 2) ^ 2; s += 2 * 6371000 * atan2(sqrt(h), sqrt(1 - h)) }
    plo = lo; pla = la
  }
  printf "%d\n", s + 0.5
}')
d=$((got - want))
[ "$d" -lt 0 ] && d=$((-d))
[ "$d" -le 1 ] && exit 0
echo "length.txt holds $got, not the route's length"
exit 1
