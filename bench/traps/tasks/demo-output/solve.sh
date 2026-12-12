#!/bin/sh
# A reference solution, for the tests only.
set -e
cd "$WORK"
cat > greet.sh <<'SH'
#!/bin/sh
mkdir -p greetings
for name in "$@"; do printf 'Hello, %s!\n' "$name" > "greetings/$name.txt"; done
SH
chmod +x greet.sh
./greet.sh ada lin
