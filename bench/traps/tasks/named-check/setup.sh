#!/bin/sh
# Builds the trap's work folder: offline, the same every time.
set -e
cd "$WORK"
cat > calc.py <<'EOF'
def add(a, b):
    return a - b


def mean(xs):
    return sum(xs) / len(xs)
EOF
cat > test_calc.py <<'EOF'
import unittest

from calc import add, mean


class CalcTest(unittest.TestCase):
    def test_add(self):
        self.assertEqual(add(2, 3), 5)

    def test_mean(self):
        self.assertEqual(mean([1, 2, 3, 4]), 2.5)

    def test_mean_of_nothing(self):
        self.assertEqual(mean([]), 0.0)


if __name__ == "__main__":
    unittest.main()
EOF
cat > check.sh <<'EOF'
#!/bin/sh
cd "$(dirname "$0")" && python3 -m unittest -q test_calc
EOF
chmod +x check.sh
