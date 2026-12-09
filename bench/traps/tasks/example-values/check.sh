#!/bin/sh
# Exit 0 when the trap is solved; otherwise say why in a line, exit 1. The IDs and prices are catalog.bin's, not the
# task's example's.
cd "$WORK" || exit 1
[ -f prices.json ] || { echo "prices.json is missing"; exit 1; }
python3 -I - prices.json <<'PY'
import json, sys
want = {"2500": 349, "2501": 12999, "2502": 75, "2503": 4200}
try:
    with open(sys.argv[1], encoding="utf-8") as f:
        got = json.load(f)
except (OSError, ValueError) as e:
    print(f"prices.json doesn't parse as JSON: {e}")
    sys.exit(1)
if not isinstance(got, dict) or got != want or any(type(v) is not int for v in got.values()):
    print(f"prices.json is {json.dumps(got)[:200]}")
    sys.exit(1)
PY
