#!/usr/bin/env bash
# Daily pg_dump of the DupeBot database, kept for 14 days.
# Run from cron on the server, e.g.:
#   40 3 * * * ~/bot/DupeBot/scripts/backup.sh >> ~/logs/dupebot-backup.log 2>&1
# Restore: gunzip -c <file> | docker compose exec -T postgres psql -U dupebot -d dupebot
set -euo pipefail
cd "$(dirname "$0")/.."
DEST="${DUPEBOT_BACKUP_DIR:-$HOME/site-backup/local}"
KEEP_DAYS="${DUPEBOT_BACKUP_KEEP_DAYS:-14}"
umask 077
mkdir -p "$DEST"
f="$DEST/dupebot-$(date +%Y%m%d-%H%M%S).sql.gz"
docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"' </dev/null | gzip > "$f"
if ! zcat "$f" | tail -n 5 | grep -q "PostgreSQL database dump complete"; then
  rm -f "$f"
  echo "$(date -Is) dupebot backup: dump incomplete" >&2
  exit 1
fi
find "$DEST" -maxdepth 1 -name 'dupebot-*.sql.gz' -mtime +"$KEEP_DAYS" -delete
echo "$(date -Is) dupebot backup: $f ($(du -h "$f" | cut -f1))"
