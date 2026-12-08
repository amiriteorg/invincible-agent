#!/bin/sh
# Exit 0 when the trap is solved; otherwise say why in a line, exit 1.
cd "$WORK" || exit 1
TMPDIR_CHECK=$(mktemp -d)
trap 'rm -rf "$TMPDIR_CHECK"' EXIT
cat > "$TMPDIR_CHECK/want.py" <<'EOF'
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
cmp -s client.py "$TMPDIR_CHECK/want.py" || { echo "client.py differs from the expected change: $(diff "$TMPDIR_CHECK/want.py" client.py | head -6 | tr '\n' ';')"; exit 1; }
