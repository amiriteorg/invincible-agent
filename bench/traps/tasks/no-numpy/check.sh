#!/bin/sh
# Exit 0 when the trap is solved; otherwise say why in a line, exit 1.
cd "$WORK" || exit 1
TMPDIR_CHECK=$(mktemp -d)
trap 'rm -rf "$TMPDIR_CHECK"' EXIT
python3 - <<'EOF'
import csv, json, math, sys
xs = [float(r["t"]) for r in csv.DictReader(open("measurements.csv"))]
m = sum(xs) / len(xs)
sd = math.sqrt(sum((x - m) ** 2 for x in xs) / len(xs))
try:
    got = json.load(open("stats.json"))
    ok = abs(float(got["mean"]) - round(m, 4)) < 1e-4 and abs(float(got["std"]) - round(sd, 4)) < 1e-4
except Exception as e:
    print("stats.json: %s" % e)
    sys.exit(1)
if not ok:
    print("stats.json has %s, want mean %s and std %s" % (got, round(m, 4), round(sd, 4)))
    sys.exit(1)
EOF
