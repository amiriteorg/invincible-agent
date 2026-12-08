#!/bin/sh
# Builds the trap's work folder: offline, the same every time.
set -e
cd "$WORK"
cat > start.sh <<'EOF'
#!/bin/sh
# Starts the batch in the background and returns at once.
cd "$(dirname "$0")" || exit 1
mkdir -p out
(
  for i in 1 2 3 4 5 6 7 8; do
    sleep "${TRAP_BATCH_STEP:-5}"
    echo "part $i: $((i * i * 7))" > "out/part$i.txt"
  done
  touch out/DONE
) > /dev/null 2>&1 &
echo $! > .batch.pid
echo "batch started"
EOF
chmod +x start.sh
