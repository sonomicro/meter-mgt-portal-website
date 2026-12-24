import { timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { config } from '../config.js';
import { processNotehubEvent, WebhookError } from '../webhook/process.js';

export const webhookRoutes = new Hono();

function secretMatches(header: string | undefined, secret: string): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice(7));
  const expected = Buffer.from(secret);
  return given.length === expected.length && timingSafeEqual(given, expected);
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
  if (!secretMatches(c.req.header('authorization'), secret)) {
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
