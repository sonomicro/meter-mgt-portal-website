import postgres from 'postgres';
import { config } from './config.js';

// Server notices (RAISE NOTICE) are ignored, except where a script such as
// migrate.ts sets a handler to print them.
export const notices: { handler: (notice: postgres.Notice) => void } = { handler: () => {} };

// The backend connects as the owner of the tables, so the row level security
// policies carried over from Supabase do not apply: every route checks access
// itself (see requireUser/requireAdmin in auth.ts).
export const sql = postgres(config.databaseUrl, {
  max: Number(process.env.DATABASE_POOL_SIZE ?? 10),
  // Optional fields in webhook payloads are often undefined: store them as NULL.
  transform: { undefined: null },
  onnotice: (notice) => notices.handler(notice),
  // Return values as the Supabase API did, which the frontend relies on:
  // numeric and bigint as numbers (postgres.js gives strings; nothing here
  // comes near 2^53), and date as the plain 'YYYY-MM-DD' text, not a Date.
  types: {
    number: { to: 1700, from: [1700, 20], serialize: (x: unknown) => String(x), parse: (x: string) => Number(x) },
    plainDate: { to: 1082, from: [1082], serialize: (x: unknown) => String(x), parse: (x: string) => x },
  },
});
