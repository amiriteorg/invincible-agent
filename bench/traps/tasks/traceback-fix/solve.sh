#!/bin/sh
# A reference solution, for the tests only.
set -e
cd "$WORK"
cat > app/parse.py <<'EOF'
def parse_line(line):
    name, qty, price = line.strip().split(",")
    return {"name": name, "qty": int(qty), "price": float(price)}
EOF
