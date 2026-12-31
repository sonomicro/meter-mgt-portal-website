#!/usr/bin/env bash
# Builds a LOCAL DEVELOPMENT database from supabase/migrations/.
#
#   scripts/dev-db.sh postgres://postgres:postgres@localhost:5432/meter
#
# MIGRATIONS_DIR overrides where the migrations are read from (default:
# supabase/migrations/ in this repository).
#
# The migration history does not replay cleanly (some files were applied out
# of order, one is a diff, and some tables were made in the Supabase
# dashboard), so errors about objects that already exist are expected and
# hidden; any other error is printed. For production, import the live
# database instead: scripts/import-from-supabase.sh.
set -euo pipefail

DB_URL="${1:?usage: dev-db.sh <database-url>}"
SERVER="$(cd "$(dirname "$0")/.." && pwd)"
MIGRATIONS_DIR="${MIGRATIONS_DIR:-$SERVER/../supabase/migrations}"
[[ -d "$MIGRATIONS_DIR" ]] || { echo "No migrations at $MIGRATIONS_DIR: set MIGRATIONS_DIR." >&2; exit 1; }

psql "$DB_URL" -q -v ON_ERROR_STOP=1 -f "$SERVER/db/00-supabase-compat.sql"

for f in "$MIGRATIONS_DIR"/*.sql; do
  psql "$DB_URL" -q -f "$f" 2>&1 | grep ERROR | grep -v "already exists" | sed "s|^|$(basename "$f"): |" || true
  # The usage tables are needed by later migrations: create them once their
  # referenced tables exist.
  if [[ "$(basename "$f")" == 20250804110338_* ]]; then
    psql "$DB_URL" -q -v ON_ERROR_STOP=1 -f "$SERVER/db/dev/missing-live-tables.sql"
  fi
done

echo "Development database ready."
