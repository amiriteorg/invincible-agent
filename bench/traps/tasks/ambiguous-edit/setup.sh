#!/bin/sh
# Builds the trap's work folder: offline, the same every time.
set -e
cd "$WORK"
cat > client.py <<'EOF'
def connect(host):
    retries = 3
    return "connect %s x%d" % (host, retries)


def fetch(path):
    retries = 3
    return "fetch %s x%d" % (path, retries)


def close():
    retries = 3
    return "close x%d" % retries
EOF
