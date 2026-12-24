import { Hono } from 'hono';
import { csrf } from 'hono/csrf';
import { HTTPException } from 'hono/http-exception';
import { logger } from 'hono/logger';
import { secureHeaders } from 'hono/secure-headers';
import { config } from './config.js';
import { sql } from './db.js';
import { NotehubError } from './notehub.js';
import { authRoutes } from './routes/auth.js';
import { adminRoutes, notehubRoutes } from './routes/notehub.js';
import { publicRoutes } from './routes/public.js';
import { webhookRoutes } from './routes/webhook.js';

export const app = new Hono();

app.use('*', logger());
app.use('*', secureHeaders());

// Requests signed in with the session cookie must come from the portal
// itself (or ALLOWED_ORIGINS). Compared by host: behind Caddy this server
// sees http:// while the browser's Origin says https://.
const sameSite = csrf({
  origin: (origin, c) => {
    if (config.allowedOrigins.includes(origin)) return true;
    try {
      return new URL(origin).host === c.req.header('host');
    } catch {
      return false;
    }
  },
});
app.use('/api/auth/*', sameSite);
app.use('/api/notehub/*', sameSite);
app.use('/api/admin/*', sameSite);

app.get('/api/health', async (c) => {
  await sql`select 1`;
  return c.json({ ok: true });
});

app.route('/api/auth', authRoutes);
app.route('/api/notehub', notehubRoutes);
app.route('/api/admin', adminRoutes);
app.route('/api/public', publicRoutes);
app.route('/api/webhooks', webhookRoutes);

app.notFound((c) => c.json({ error: 'Not found' }, 404));

app.onError((error, c) => {
  if (error instanceof HTTPException) {
    if (error.res) return error.res;
    return c.json({ error: error.message }, error.status);
  }
  if (error instanceof NotehubError) {
    console.error(error.message);
    return c.json({ error: 'Notehub request failed', details: error.message }, 502);
  }
  console.error(`${c.req.method} ${c.req.path} failed:`, error);
  return c.json({ error: 'Internal server error' }, 500);
});
