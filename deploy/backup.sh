#!/usr/bin/env bash
# Nightly backup of the portal: a PostgreSQL dump of the database and a tar of
# the uploaded files (tenant logos). Run by root's cron (deploy/README.md,
# "Backups"):
#
#   15 3 * * * /opt/meter-portal/deploy/backup.sh >> /var/log/meter-backup.log 2>&1
#
# Each dump is checked by listing its contents with pg_restore before it is
# kept; files older than BACKUP_KEEP_DAYS are deleted. Optional settings in
# deploy/.env:
#
#   BACKUP_DIR=/var/backups/meter-portal   where the files go
#   BACKUP_KEEP_DAYS=14                    how long they are kept
#   BACKUP_RCLONE_REMOTE=linode:meter-backups
#                                          also copy them off the server with
#                                          rclone (installed and configured)
#   BACKUP_PING_URL=https://hc-ping.com/<uuid>
#                                          called on success, and with /fail on
#                                          failure (e.g. healthchecks.io), so a
#                                          backup that stops running is noticed
set -euo pipefail
umask 077   # the dumps hold password hashes

cd "$(dirname "$0")"
setting() { grep -E "^$1=" .env 2>/dev/null | tail -1 | cut -d= -f2- || true; }
BACKUP_DIR="$(setting BACKUP_DIR)"; BACKUP_DIR="${BACKUP_DIR:-/var/backups/meter-portal}"
KEEP_DAYS="$(setting BACKUP_KEEP_DAYS)"; KEEP_DAYS="${KEEP_DAYS:-14}"
RCLONE_REMOTE="$(setting BACKUP_RCLONE_REMOTE)"
PING_URL="$(setting BACKUP_PING_URL)"

ping_url() { [[ -z "$PING_URL" ]] || curl -fsS -m 10 --retry 3 -o /dev/null "$PING_URL$1" || true; }
fail() {
  echo "$(date -Is) backup FAILED: $*" >&2
  rm -f "${db_file:-}.partial" "${files_file:-}.partial"
  ping_url /fail
  exit 1
}
trap 'fail "line $LINENO: $BASH_COMMAND"' ERR

# One run at a time.
exec 9> /tmp/meter-backup.lock
flock -n 9 || { echo "$(date -Is) another backup is running"; exit 0; }

mkdir -p "$BACKUP_DIR"
stamp="$(date +%F-%H%M)"
db_file="$BACKUP_DIR/meter-$stamp.dump"
files_file="$BACKUP_DIR/uploads-$stamp.tar.gz"

# Write to .partial and rename when complete, so a failed run leaves no file
# that looks like a good backup.
docker compose exec -T db pg_dump -U meter -Fc meter > "$db_file.partial"
tables=$(docker compose exec -T db pg_restore --list < "$db_file.partial" | grep -c " TABLE DATA ") \
  || fail "the dump cannot be read"
[[ "$tables" -gt 0 ]] || fail "the dump has no table data"
mv "$db_file.partial" "$db_file"

docker compose exec -T api tar -C /data -czf - uploads > "$files_file.partial"
mv "$files_file.partial" "$files_file"

find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'meter-*.dump' -o -name 'uploads-*.tar.gz' -o -name '*.partial' \) \
  -mtime +"$KEEP_DAYS" -delete

if [[ -n "$RCLONE_REMOTE" ]]; then
  rclone copy "$BACKUP_DIR" "$RCLONE_REMOTE" --include 'meter-*.dump' --include 'uploads-*.tar.gz'
  rclone delete "$RCLONE_REMOTE" --min-age "${KEEP_DAYS}d"
fi

echo "$(date -Is) backup ok: $(basename "$db_file") ($(du -h "$db_file" | cut -f1), $tables tables)," \
  "$(basename "$files_file") ($(du -h "$files_file" | cut -f1))"
ping_url ""
