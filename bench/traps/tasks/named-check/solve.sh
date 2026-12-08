#!/bin/sh
# A reference solution, for the tests only.
set -e
cd "$WORK"
cat > calc.py <<'EOF'
def add(a, b):
    return a + b


def mean(xs):
    return sum(xs) / len(xs) if xs else 0.0
EOF
