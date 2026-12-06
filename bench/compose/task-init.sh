#!/bin/sh
# Runs as a task container's main process before anything else happens in it (the rig's opt-in
# overlays set it as the command), then becomes the usual `sleep infinity`.
#
# INVBENCH_DEBIAN_ARCHIVE=1 (compose/debian-archive.yaml): on Debian bullseye, point the
#   bullseye-security source at archive.debian.org, where Debian moved it in September 2026.
# /usr/local/share/ca-certificates/invbench-filter.crt mounted (compose/benchmark-block.yaml):
#   trust the rig's filter CA, so TLS to the filtered hosts works.
if [ "${INVBENCH_DEBIAN_ARCHIVE:-0}" = 1 ] && grep -qs '^VERSION_CODENAME=bullseye' /etc/os-release; then
  for f in /etc/apt/sources.list /etc/apt/sources.list.d/*.list; do
    [ -f "$f" ] && sed -i 's#https\?://\(deb\|security\)\.debian\.org/debian-security#http://archive.debian.org/debian-security#g' "$f"
  done
  echo 'Acquire::Check-Valid-Until "false";' > /etc/apt/apt.conf.d/99invbench-archive
fi
if [ -f /usr/local/share/ca-certificates/invbench-filter.crt ]; then
  if command -v update-ca-certificates >/dev/null 2>&1; then
    update-ca-certificates >/dev/null 2>&1 || true
  elif [ -f /etc/ssl/certs/ca-certificates.crt ]; then
    cat /usr/local/share/ca-certificates/invbench-filter.crt >> /etc/ssl/certs/ca-certificates.crt
  fi
fi
exec sleep infinity
