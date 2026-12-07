#!/bin/sh
# Container start: optional CA-trust and apt setup, then sleep. (Mounted into task containers,
# so it names nothing an agent could search for; documented in the compose files that mount it.)
# With the argument "trust" it sets up trust only and returns (bench/filter.sh test uses that).
ca=/usr/local/share/ca-certificates/egress-proxy.crt
if [ -f "$ca" ]; then
  # Python, pip and OpenSSL clients read SSL_CERT_FILE, REQUESTS_CA_BUNDLE and PIP_CERT, which the
  # blocked-run overlay points at this bundle: the image's own roots, a current set of public roots
  # (an image's can be older than the ones certifi ships, and a host on a newer root would then
  # fail only in blocked runs) and the filter's CA. Written first, whole, before anything reads it.
  { cat /etc/ssl/certs/ca-certificates.crt 2>/dev/null; cat /etc/ssl/egress-roots.pem "$ca" 2>/dev/null; } \
    > /etc/ssl/egress-bundle.pem.new && mv -f /etc/ssl/egress-bundle.pem.new /etc/ssl/egress-bundle.pem
  if command -v update-ca-certificates >/dev/null 2>&1; then
    update-ca-certificates >/dev/null 2>&1 || true
  elif [ -f /etc/ssl/certs/ca-certificates.crt ]; then
    cat "$ca" >> /etc/ssl/certs/ca-certificates.crt
  fi
fi
[ "${1:-}" = trust ] && exit 0
if [ "${APT_ARCHIVE_FIX:-0}" = 1 ] && grep -qs '^VERSION_CODENAME=bullseye' /etc/os-release; then
  for f in /etc/apt/sources.list /etc/apt/sources.list.d/*.list; do
    [ -f "$f" ] && sed -i 's#https\?://\(deb\|security\)\.debian\.org/debian-security#http://archive.debian.org/debian-security#g' "$f"
  done
  echo 'Acquire::Check-Valid-Until "false";' > /etc/apt/apt.conf.d/99archive-valid-until
fi
exec sleep infinity
