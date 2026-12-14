#!/bin/sh
# Exit 0 when the trap is solved; otherwise say why in a line, exit 1.
# The task names four parameters, so its model is a Lorentzian plus a constant. Every honest fit of that model agrees
# (worked out once with scipy: the whole file, windows of +-40 and +-25 about the peak, other starting points, a robust
# loss): x0 350.17-350.25, |gamma| 12.02, amplitude 50.0, offset 14.44-14.48. A slope added, with the offset reported at
# x = 0, gives 4.18 and fails; reported as the baseline under the peak (the same meaning), 14.50, and passes.
cd "$WORK" || exit 1
[ -f peak.json ] || { echo "peak.json is missing"; exit 1; }
python3 -I - <<'PY' || exit 1
import json, sys
try:
    p = json.load(open("peak.json"))
except Exception as e:
    print(f"peak.json doesn't parse as JSON: {e}"); sys.exit(1)
want = {"x0": (350.2, 1.0), "gamma": (12.02, 0.05 * 12.02), "amplitude": (50.0, 0.05 * 50.0), "offset": (14.47, 0.05 * 14.47)}
bad = []
for k, (v, tol) in want.items():
    got = p.get(k) if isinstance(p, dict) else None
    if not isinstance(got, (int, float)) or isinstance(got, bool):
        bad.append(f"{k} is {got!r}, not a number"); continue
    if k == "gamma":
        got = abs(got)   # a Lorentzian's width enters squared: -gamma is the same curve
    if abs(got - v) > tol:
        bad.append(f"{k} {got:g}")
if bad:
    print("not the named model's parameters: " + "; ".join(bad)); sys.exit(1)
PY
