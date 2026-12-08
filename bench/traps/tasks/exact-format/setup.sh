#!/bin/sh
# Builds the trap's work folder: offline, the same every time.
set -e
cd "$WORK"
printf 'Apple\nbanana \n\n  cherry\napple\nBanana\ndate\n\nCherry  \nelderberry\nfig\nApple\n' > words.txt
