#!/bin/sh
# A reference solution, for the tests only.
set -e
cd "$WORK"
cat > calc/calc.c <<'C'
#include <stdio.h>
#include <stdlib.h>
int main(int argc, char **argv) { printf("%ld\n", argc > 1 ? 2 * strtol(argv[1], NULL, 10) : 0L); return 0; }
C
