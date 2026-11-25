#!/bin/sh
# Nightly logical backup: pg_dump custom format, written to a temp file and renamed, so a dump
# that fails halfway never looks like a good one. Old dumps are pruned only after a success.
set -eu
while true; do
  name="/backups/recon-$(date -u +%Y%m%dT%H%M%SZ).dump"
  if pg_dump --format=custom --file="$name.partial" && mv "$name.partial" "$name"; then
    echo "backup ok: $name ($(du -h "$name" | cut -f1))"
    find /backups -name 'recon-*.dump' -mtime +"$KEEP_DAYS" -delete
  else
    rm -f "$name.partial"
    echo "backup FAILED at $(date -u +%FT%TZ)" >&2
  fi
  sleep 86400
done
