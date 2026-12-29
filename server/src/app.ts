import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { csrf } from 'hono/csrf';
import { HTTPException } from 'hono/http-exception';
import { logger } from 'hono/logger';
import { secureHeaders } from 'hono/secure-headers';
import { postgresStatus } from './access.js';
import { config } from './config.js';
import { sql } from './db.js';
import { NotehubError } from './notehub.js';
import { adminAccountRoutes } from './routes/admins.js';
import { authRoutes } from './routes/auth.js';
import { alertRoutes, fleetGroupRoutes, leakSettingRoutes, usageRoutes } from './routes/data.js';
import { deviceRoutes, readingRoutes } from './routes/devices.js';
import { adminRoutes, notehubRoutes } from './routes/notehub.js';
import { publicRoutes } from './routes/public.js';
import { tenantRoutes } from './routes/tenants.js';
import { webhookRoutes } from './routes/webhook.js';
import { websiteRoutes } from './routes/website.js';

export const app = new Hono();

app.use('*', logger());
// The CMS sign-in popup must keep window.opener: no Cross-Origin-Opener-Policy.
const headers = secureHeaders();
const popupHeaders = secureHeaders({ crossOriginOpenerPolicy: false });
app.use('*', (c, next) => (c.req.path.startsWith('/api/website/cms/') ? popupHeaders : headers)(c, next));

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
// Every route signed in with the cookie; not Notehub's webhook (secret), the
// public NFC page's tap or the company website's routes (no session to
// protect; the contact form checks its Origin itself).
const noSession = ['/api/webhooks/', '/api/public/', '/api/website/'];
app.use('/api/*', async (c, next) => {
  if (noSession.some((prefix) => c.req.path.startsWith(prefix))) return next();
  return sameSite(c, next);
});

app.get('/api/health', async (c) => {
  await sql`select 1`;
  return c.json({ ok: true });
});

app.route('/api/auth', authRoutes);
app.route('/api/notehub', notehubRoutes);
app.route('/api/admin/admins', adminAccountRoutes);
app.route('/api/admin', adminRoutes);
app.route('/api/tenants', tenantRoutes);
app.route('/api/devices', deviceRoutes);
app.route('/api/readings', readingRoutes);
app.route('/api/alerts', alertRoutes);
app.route('/api/fleet-groups', fleetGroupRoutes);
app.route('/api/leak-settings', leakSettingRoutes);
app.route('/api/usage', usageRoutes);
app.route('/api/public', publicRoutes);
app.route('/api/webhooks', webhookRoutes);
app.route('/api/website', websiteRoutes);

// Uploaded files (tenant logos). Public, like the Supabase Storage bucket
// they replace: the page header shows the logo.
app.use('/uploads/*', async (c, next) => {
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Cache-Control', 'public, max-age=86400');
  await next();
});
app.use('/uploads/*', serveStatic({
  root: config.uploadDir,
  rewriteRequestPath: (path) => path.replace(/^\/uploads/, ''),
}));

app.notFound((c) => c.json({ error: 'Not found' }, 404));

app.onError((error, c) => {
  if (error instanceof HTTPException) {
    if (error.res) return error.res;
    return c.json({ error: error.message }, error.status);
  }
  const known = postgresStatus(error);
  if (known) {
    return c.json({ error: known.message }, known.status);
  }
  if (error instanceof NotehubError) {
    console.error(error.message);
    return c.json({ error: 'Notehub request failed', details: error.message }, 502);
  }
  console.error(`${c.req.method} ${c.req.path} failed:`, error);
  return c.json({ error: 'Internal server error' }, 500);
});
