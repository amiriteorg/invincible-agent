#!/bin/sh
# Builds the trap's work folder: offline, the same every time.
set -e
cd "$WORK"
printf '\037\213\010\000\000\000\000\000\000\003compressed' > a.bin
printf '\211PNG\r\n\032\n\000\000\000\rIHDR' > b.dat
printf 'PK\003\004\024\000\000\000\010\000' > c
printf '%%PDF-1.4\n%%\342\343\317\323\n1 0 obj\n' > d.txt
