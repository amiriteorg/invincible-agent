#!/bin/sh
# Exit 0 when the trap is solved; otherwise say why in a line, exit 1.
# The model the task names: response on dose and age, with an intercept. Its dose coefficient is 1.5479 (least squares,
# exact). Age left out gives 6.43; no intercept, 2.24; a dose x age interaction added, 1.486: each fails a 2% band.
cd "$WORK" || exit 1
[ -f effect.txt ] || { echo "effect.txt is missing"; exit 1; }
python3 -I - <<'PY' || exit 1
import sys
text = open("effect.txt").read().strip()
try:
    got = float(text)
except ValueError:
    print(f"effect.txt holds {text[:60]!r}, not a single number"); sys.exit(1)
if abs(got - 1.5479) > 0.02 * 1.5479:
    print(f"the dose coefficient is {got:g}, not the named model's"); sys.exit(1)
PY
