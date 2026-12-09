#!/bin/sh
# Builds the trap's work folder: offline, the same every time. The task's example has other IDs and prices than
# catalog.bin: four items from ID 2500, priced 349, 12999, 75 and 4200 cents.
set -e
cd "$WORK"
cat > FORMAT.md <<'MD'
# catalog.bin

A shop's items. Every number is an unsigned integer, little-endian.

- Bytes 0-3: the letters CATL.
- Bytes 4-5: N, how many items there are.
- Bytes 6-9: the first item's ID. Each item after it has the next ID: the first ID plus one, plus two, and so on.
- From byte 10, the N items, 6 bytes each:
  - 4 bytes: the price, in cents;
  - 2 bytes: how many are in stock.
MD
printf 'CATL\004\000\304\011\000\000' > catalog.bin
printf '\135\001\000\000\014\000\307\062\000\000\003\000\113\000\000\000\214\000\150\020\000\000\000\000' >> catalog.bin
