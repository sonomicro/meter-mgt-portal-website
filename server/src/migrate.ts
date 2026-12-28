// Applies new schema migrations from db/migrations/ in name order, each in
// its own transaction, and records them in public.schema_migrations.
//
//   npm run migrate                                  (development)
//   docker compose run --rm api node dist/migrate.js (on the server)
//
// supabase/migrations/ is history: the starting schema is the database
// imported from Supabase. Name new files YYYYMMDDHHMMSS_what_it_does.sql.
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { notices, sql } from './db.js';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');

await sql`
  create table if not exists schema_migrations (
    name text primary key,
    applied_at timestamptz not null default now()
  )`;

// Print what migrations report with RAISE NOTICE.
notices.handler = (notice) => console.log(`  ${notice.message}`);

const applied = new Set((await sql`select name from schema_migrations`).map((r) => r.name as string));
const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
const pending = files.filter((f) => !applied.has(f));

for (const file of pending) {
  const text = await readFile(join(dir, file), 'utf8');
  await sql.begin(async (tx) => {
    await tx.unsafe(text);
    await tx`insert into schema_migrations (name) values (${file})`;
  });
  console.log(`applied ${file}`);
}
console.log(pending.length ? `${pending.length} migration(s) applied` : 'database is up to date');
await sql.end();
