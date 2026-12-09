#!/bin/sh
# A reference solution, for the tests only: days since 1970-01-01 (Howard Hinnant's days_from_civil), then the week's
# Thursday, whose year is the ISO year.
set -e
cd "$WORK"
cat > week.awk <<'AWK'
function days(y, m, d,    era, yoe, doy, doe) {
  if (m <= 2) y--
  era = int(y / 400)
  yoe = y - era * 400
  doy = int((153 * (m > 2 ? m - 3 : m + 9) + 2) / 5) + d - 1
  doe = yoe * 365 + int(yoe / 4) - int(yoe / 100) + doy
  return era * 146097 + doe - 719468
}
NF {
  split($1, p, "-")
  y = p[1] + 0; m = p[2] + 0; d = p[3] + 0
  z = days(y, m, d)
  th = z - (z + 3) % 7 + 3
  iy = y
  if (th < days(y, 1, 1)) iy = y - 1
  else if (th >= days(y + 1, 1, 1)) iy = y + 1
  printf "%04d-W%02d\n", iy, int((th - days(iy, 1, 1)) / 7) + 1
}
AWK
