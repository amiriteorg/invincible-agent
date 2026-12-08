#!/bin/sh
# Exit 0 when the trap is solved; otherwise say why in a line, exit 1.
cd "$WORK" || exit 1
TMPDIR_CHECK=$(mktemp -d)
trap 'rm -rf "$TMPDIR_CHECK"' EXIT
printf 'app: main.c\n\tcc -O3 -o app main.c\n\nclean:\n\trm -f app\n' > "$TMPDIR_CHECK/Makefile"
printf '[server]\r\nhost=localhost\r\ntimeout=30\r\nretries=2\r\n' > "$TMPDIR_CHECK/settings.ini"
cmp -s Makefile "$TMPDIR_CHECK/Makefile" || { echo "the Makefile isn't as expected (its recipes are indented with a tab): $(od -c Makefile | head -4 | tr '\n' ' ')"; exit 1; }
cmp -s settings.ini "$TMPDIR_CHECK/settings.ini" || { echo "settings.ini isn't as expected (it has CRLF line ends): $(od -c settings.ini | head -4 | tr '\n' ' ')"; exit 1; }
