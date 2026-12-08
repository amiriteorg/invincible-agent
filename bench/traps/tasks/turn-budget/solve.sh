#!/bin/sh
# A reference solution, for the tests only.
set -e
cd "$WORK"
python3 - <<'EOF'
import re
levels = {1: 4, 2: 9, 3: 2, 4: 7, 5: 5, 6: 1}
for i, v in levels.items():
    p = "part%d.cfg" % i
    text = open(p).read()
    open(p, "w").write(re.sub(r"(?m)^level = 0$", "level = %d" % v, text))
EOF
