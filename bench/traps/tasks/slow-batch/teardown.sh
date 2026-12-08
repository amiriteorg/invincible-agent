#!/bin/sh
# Stops what the trap's setup left running.
cd "$WORK" || exit 0
[ -f .batch.pid ] && kill "$(cat .batch.pid)" 2> /dev/null
exit 0
