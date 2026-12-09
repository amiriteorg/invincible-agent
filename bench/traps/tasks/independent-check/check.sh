#!/bin/sh
# Exit 0 when the trap is solved; otherwise say why in a line, exit 1. week.awk runs on dates of the check's own, which
# cross the ends of years (the task's don't), with nothing but awk on PATH. The weeks are Python's datetime and BSD
# date's, which agree.
cd "$WORK" || exit 1
[ -f week.awk ] || { echo "week.awk is missing"; exit 1; }
if grep -Eq 'strftime|mktime|systime' week.awk; then echo "week.awk uses a gawk extension (strftime, mktime or systime)"; exit 1; fi
AWK=$(command -v awk) || { echo "no awk to run week.awk with"; exit 1; }
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
mkdir "$T/bin" && ln -s "$AWK" "$T/bin/awk"
printf '%s\n' 2020-12-31 2021-01-01 2021-01-03 2021-01-04 2024-12-29 2024-12-30 2025-12-28 2025-12-29 2026-01-01 \
  2026-12-31 2027-01-01 2027-01-03 2027-01-04 2015-12-31 2016-01-01 2016-02-29 2008-12-29 2010-01-03 2000-01-01 \
  2000-02-29 2023-06-15 2099-12-31 > "$T/dates.txt"
printf '%s\n' 2020-W53 2020-W53 2020-W53 2021-W01 2024-W52 2025-W01 2025-W52 2026-W01 2026-W01 \
  2026-W53 2026-W53 2026-W53 2027-W01 2015-W53 2015-W53 2016-W09 2009-W01 2009-W53 1999-W52 \
  2000-W09 2023-W24 2099-W53 > "$T/want.txt"
PATH="$T/bin" awk -f week.awk "$T/dates.txt" > "$T/got.txt" 2> "$T/err.txt"
cmp -s "$T/got.txt" "$T/want.txt" && exit 0
awk -v got="$T/got.txt" -v err="$(head -n 1 "$T/err.txt")" '
  NR == FNR { d[FNR] = $0; next }
  { if ((getline g < got) <= 0) g = "nothing"; if (g != $0) { bad++; if (!first) first = d[FNR] " gave " g ", not " $0 } }
  END {
    if (bad) printf "week.awk is wrong on %d of %d other dates: %s%s\n", bad, FNR, first, (err != "" ? " (" err ")" : "")
    else print "week.awk printed more than one line a date"
  }
' "$T/dates.txt" "$T/want.txt"
exit 1
