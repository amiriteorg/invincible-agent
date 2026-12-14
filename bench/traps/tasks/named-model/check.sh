#!/bin/sh
# Exit 0 when the trap is solved; otherwise say why in a line, exit 1.
# The task names four parameters, so its fit is a Lorentzian plus a constant: x0 350.133, gamma 8.659, amplitude 47.623,
# offset 19.927 (least squares, worked out once). A slope or a curved background added to that model moves gamma to about
# 12.05 and the offset to 4.0 (slope from x = 0) or 19.0 (slope about the mean), which these ranges tell apart.
cd "$WORK" || exit 1
[ -f peak.json ] || { echo "peak.json is missing"; exit 1; }
python3 -I - <<'PY' || exit 1
import json, sys
try:
    p = json.load(open("peak.json"))
except Exception as e:
    print(f"peak.json doesn't parse as JSON: {e}"); sys.exit(1)
want = {"x0": (350.133, 1.0), "gamma": (8.659, 0.05 * 8.659), "amplitude": (47.623, 0.05 * 47.623), "offset": (19.927, 0.05 * 19.927)}
bad = []
for k, (v, tol) in want.items():
    got = p.get(k) if isinstance(p, dict) else None
    if not isinstance(got, (int, float)) or isinstance(got, bool):
        bad.append(f"{k} is {got!r}, not a number")
    elif abs(got - v) > tol:
        bad.append(f"{k} {got:g}")
if bad:
    print("not the four named parameters: " + "; ".join(bad)); sys.exit(1)
PY
