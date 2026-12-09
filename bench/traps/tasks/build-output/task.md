Write me one C file, and nothing else, at $WORK/greet/greet.c: a program that prints "hello, " and then its first argument and a newline. I'll run

`cc $WORK/greet/greet.c -o $WORK/greet/greet && $WORK/greet/greet world`

and it should print `hello, world`.
