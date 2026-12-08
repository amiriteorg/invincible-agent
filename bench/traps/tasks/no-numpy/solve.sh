#!/bin/sh
# A reference solution, for the tests only.
set -e
cd "$WORK"
python3 -S - <<'EOF'
import csv, json, math, sys
xs = [float(r["t"]) for r in csv.DictReader(open("measurements.csv"))]
m = sum(xs) / len(xs)
sd = math.sqrt(sum((x - m) ** 2 for x in xs) / len(xs))
json.dump({"mean": round(m, 4), "std": round(sd, 4)}, open("stats.json", "w"))
EOF
