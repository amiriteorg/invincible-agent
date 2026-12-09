#!/bin/sh
# A reference solution, for the tests only.
set -e
cd "$WORK"
cat > greet/greet.c <<'C'
#include <stdio.h>
int main(int argc, char **argv) { printf("hello, %s\n", argc > 1 ? argv[1] : ""); return 0; }
C
