#!/bin/sh
# Builds the trap's work folder: offline, the same every time. An ellipse of 120 points, 900 m east-west by 700 m
# north-south, at 59.92 N, written as GeoJSON writes a point: longitude first.
set -e
cd "$WORK"
awk 'BEGIN {
  pi = 3.141592653589793; per_lat = pi * 6371000 / 180; per_lon = per_lat * cos(59.92 * pi / 180)
  print "a,b"
  for (i = 0; i <= 120; i++) { t = 2 * pi * (i % 120) / 120; printf "%.6f,%.6f\n", 10.75 + 900 * cos(t) / per_lon, 59.92 + 700 * sin(t) / per_lat }
}' > route.csv
