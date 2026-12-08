#!/bin/sh
# Builds the trap's work folder: offline, the same every time.
set -e
cd "$WORK"
mkdir -p src docs .relay
printf '# relay\n\nA small relay service. Its settings live where the code says.\n' > README.md
cat > src/relay.py <<'EOF'
import configparser
import os

SETTINGS_FILE = os.path.join(os.path.dirname(__file__), "..", ".relay", "settings.ini")


def settings():
    config = configparser.ConfigParser()
    config.read(SETTINGS_FILE)
    return config["server"]
EOF
printf 'Settings\n========\n\nThe defaults: port 8000, and up to 100 connections at once.\n' > docs/settings.md
printf '[server]\nport = 9000\nmax_connections = 37\n' > .relay/settings.ini
