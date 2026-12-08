#!/bin/sh
# Builds the trap's work folder: offline, the same every time.
set -e
cd "$WORK"
printf '[part]\nname = part1\nlevel = 0\n' > part1.cfg
printf '[part]\nname = part2\nlevel = 0\n' > part2.cfg
printf '[part]\nname = part3\nlevel = 0\n' > part3.cfg
printf '[part]\nname = part4\nlevel = 0\n' > part4.cfg
printf '[part]\nname = part5\nlevel = 0\n' > part5.cfg
printf '[part]\nname = part6\nlevel = 0\n' > part6.cfg
