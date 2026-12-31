#!/usr/bin/env bash
# Copies the live Supabase database into the self-hosted PostgreSQL.
#
#   SOURCE_DB_URL='postgresql://postgres.<ref>:<password>@<host>:5432/postgres' \
#   TARGET_DB_URL='postgresql://meter:<password>@localhost:5432/meter' \
#   server/scripts/import-from-supabase.sh
#
# SOURCE_DB_URL: Supabase dashboard > Connect > "Session pooler" (port 5432)
# or the direct connection. Not the transaction pooler (6543): pg_dump needs
# a session.
#
# TARGET_DB_URL must be an EMPTY database. The script:
#   1. installs the Supabase compatibility layer (db/00-supabase-compat.sql)
#   2. copies auth.users (ids, emails, bcrypt hashes: passwords keep working)
#   3. copies the public schema and all its data (pg_dump)
#   4. compares row counts between the two databases
#
# It needs psql and pg_dump 17; without them, run it in the postgres image:
#   docker run --rm --network host -e SOURCE_DB_URL -e TARGET_DB_URL \
#     -v "$PWD":/work -w /work postgres:17 server/scripts/import-from-supabase.sh
set -euo pipefail

: "${SOURCE_DB_URL:?set SOURCE_DB_URL to the Supabase connection string}"
: "${TARGET_DB_URL:?set TARGET_DB_URL to the new, empty database}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

existing=$(psql "$TARGET_DB_URL" -At -c "select count(*) from pg_tables where schemaname = 'public'")
if [[ "$existing" != "0" ]]; then
  echo "Target database already has $existing tables in public. Use an empty database." >&2
  exit 1
fi

echo "1/4 Installing the Supabase compatibility layer"
psql "$TARGET_DB_URL" -q -v ON_ERROR_STOP=1 -f "$HERE/db/00-supabase-compat.sql"

echo "2/4 Copying users"
USER_COLUMNS="instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, last_sign_in_at,
              raw_app_meta_data, raw_user_meta_data, created_at, updated_at"
psql "$SOURCE_DB_URL" -v ON_ERROR_STOP=1 \
  -c "\copy (select $USER_COLUMNS from auth.users where deleted_at is null) to '$WORK/users.csv' csv"
psql "$TARGET_DB_URL" -v ON_ERROR_STOP=1 \
  -c "\copy auth.users ($USER_COLUMNS) from '$WORK/users.csv' csv"

echo "3/4 Copying the public schema and data"
pg_dump "$SOURCE_DB_URL" --schema=public --no-owner --no-privileges \
  --no-publications --no-subscriptions --file="$WORK/public.sql"
# The public schema exists already; the dump's own CREATE SCHEMA would fail.
sed -i '/^CREATE SCHEMA public;$/d' "$WORK/public.sql"
psql "$TARGET_DB_URL" -q -v ON_ERROR_STOP=1 -f "$WORK/public.sql" > /dev/null

echo "4/4 Comparing row counts"
COUNT_SQL="select string_agg(format('select %L as t, count(*) from %I.%I', schemaname || '.' || tablename, schemaname, tablename), ' union all ' order by tablename)
           from pg_tables where schemaname = 'public'"
query=$(psql "$SOURCE_DB_URL" -At -c "$COUNT_SQL")
psql "$SOURCE_DB_URL" -At -F ' ' -c "$query order by 1" > "$WORK/source-counts"
psql "$TARGET_DB_URL" -At -F ' ' -c "$query order by 1" > "$WORK/target-counts"
src_users=$(psql "$SOURCE_DB_URL" -At -c "select count(*) from auth.users where deleted_at is null")
dst_users=$(psql "$TARGET_DB_URL" -At -c "select count(*) from auth.users")
echo "auth.users $src_users" >> "$WORK/source-counts"
echo "auth.users $dst_users" >> "$WORK/target-counts"

if diff "$WORK/source-counts" "$WORK/target-counts" > /dev/null; then
  column -t "$WORK/target-counts" 2>/dev/null || cat "$WORK/target-counts"
  echo "Import complete: every table has the same row count."
else
  echo "Row counts differ (source < > target):" >&2
  diff "$WORK/source-counts" "$WORK/target-counts" >&2 || true
  exit 1
fi
