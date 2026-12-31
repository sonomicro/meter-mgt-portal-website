import { serve } from '@hono/node-server';
import { app } from './app.js';
import { config } from './config.js';
import { sql } from './db.js';

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`meter-mgt API listening on port ${info.port}`);
});

async function shutdown(signal: string) {
  console.log(`${signal} received, shutting down`);
  server.close();
  await sql.end({ timeout: 5 });
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
