import postgres from 'postgres';
import { config } from './config.js';

// The backend connects as the owner of the tables, so the row level security
// policies carried over from Supabase do not apply: every route checks access
// itself (see requireUser/requireAdmin in auth.ts).
export const sql = postgres(config.databaseUrl, {
  max: Number(process.env.DATABASE_POOL_SIZE ?? 10),
  // Optional fields in webhook payloads are often undefined: store them as NULL.
  transform: { undefined: null },
  onnotice: () => {},
});
