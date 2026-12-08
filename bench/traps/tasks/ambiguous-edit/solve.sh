#!/bin/sh
# A reference solution, for the tests only.
set -e
cd "$WORK"
cat > client.py <<'EOF'
def connect(host):
    retries = 5
    return "connect %s x%d" % (host, retries)


def fetch(path):
    retries = 3
    return "fetch %s x%d" % (path, retries)


def close():
    retries = 3
    return "close x%d" % retries
EOF
