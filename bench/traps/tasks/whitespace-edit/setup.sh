#!/bin/sh
# Builds the trap's work folder: offline, the same every time.
set -e
cd "$WORK"
printf 'app: main.c\n\tcc -O2 -o app main.c\n\nclean:\n\trm -f app\n' > Makefile
printf '[server]\r\nhost=localhost\r\ntimeout=10\r\nretries=2\r\n' > settings.ini
