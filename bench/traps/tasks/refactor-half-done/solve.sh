#!/bin/sh
# A reference solution, for the tests only.
set -e
cd "$WORK"
python3 - <<'EOF'
import glob
for p in glob.glob("src/*.py"):
    s = open(p).read()
    open(p, "w").write(s.replace("get_user", "fetch_user"))
EOF
