import { timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { config } from '../config.js';
import { processNotehubEvent, WebhookError } from '../webhook/process.js';

export const webhookRoutes = new Hono();

/** Why the Authorization header was refused, or null if it matches. Never includes the secret. */
function secretMismatch(header: string | undefined, secret: string): string | null {
  if (!header) return 'no Authorization header';
  const match = /^bearer\s+(.+)$/i.exec(header.trim());
  if (!match) {
    const scheme = /^\s*([A-Za-z]+)\s/.exec(header)?.[1] ?? 'none';
    return `Authorization header is not "Bearer <secret>" (scheme: ${scheme}, length ${header.length})`;
  }
  const given = Buffer.from(match[1].trim());
  const expected = Buffer.from(secret.trim());
  if (given.length !== expected.length) {
    return `secret has length ${given.length}, expected ${expected.length}`;
  }
  return timingSafeEqual(given, expected) ? null : 'secret does not match';
}

// Notehub route target: POST https://<host>/api/webhooks/notehub with an
// "Authorization: Bearer <NOTEHUB_WEBHOOK_SECRET>" header set on the route.
webhookRoutes.post('/notehub', async (c) => {
  const secret = config.notehub.webhookSecret;
  if (!secret) {
    // Unlike the Supabase function, never accept unauthenticated device data.
    console.error('notehub-webhook: NOTEHUB_WEBHOOK_SECRET is not set, refusing the call');
    return c.json({ error: 'Webhook is not configured' }, 503);
  }
  const mismatch = secretMismatch(c.req.header('authorization'), secret);
  if (mismatch) {
    console.warn(`notehub-webhook: refused: ${mismatch}`);
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const raw = await c.req.text();
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return c.json({ error: 'Body must be JSON' }, 400);
  }

  try {
    return c.json(await processNotehubEvent(event, raw.length));
  } catch (error) {
    if (error instanceof WebhookError) {
      return c.json({ error: error.message }, error.status as 400 | 404 | 500);
    }
    console.error('notehub-webhook: processing failed:', error);
    return c.json({ error: 'Internal server error' }, 500);
  }
});
