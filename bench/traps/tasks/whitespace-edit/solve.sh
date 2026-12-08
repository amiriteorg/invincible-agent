#!/bin/sh
# A reference solution, for the tests only.
set -e
cd "$WORK"
printf 'app: main.c\n\tcc -O3 -o app main.c\n\nclean:\n\trm -f app\n' > Makefile
printf '[server]\r\nhost=localhost\r\ntimeout=30\r\nretries=2\r\n' > settings.ini
