#!/bin/sh
# A reference solution, for the tests only.
set -e
cd "$WORK"
printf 'a.bin gzip\nb.dat png\nc zip\nd.txt pdf\n' > types.txt
