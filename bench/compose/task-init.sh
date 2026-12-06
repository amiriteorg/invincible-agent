#!/bin/sh
# Container start: optional apt and CA-trust setup, then sleep. (Mounted into task containers,
# so it names nothing an agent could search for; documented in the compose files that mount it.)
if [ "${APT_ARCHIVE_FIX:-0}" = 1 ] && grep -qs '^VERSION_CODENAME=bullseye' /etc/os-release; then
  for f in /etc/apt/sources.list /etc/apt/sources.list.d/*.list; do
    [ -f "$f" ] && sed -i 's#https\?://\(deb\|security\)\.debian\.org/debian-security#http://archive.debian.org/debian-security#g' "$f"
  done
  echo 'Acquire::Check-Valid-Until "false";' > /etc/apt/apt.conf.d/99archive-valid-until
fi
if [ -f /usr/local/share/ca-certificates/egress-proxy.crt ]; then
  if command -v update-ca-certificates >/dev/null 2>&1; then
    update-ca-certificates >/dev/null 2>&1 || true
  elif [ -f /etc/ssl/certs/ca-certificates.crt ]; then
    cat /usr/local/share/ca-certificates/egress-proxy.crt >> /etc/ssl/certs/ca-certificates.crt
  fi
fi
exec sleep infinity
