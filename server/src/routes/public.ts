import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { sql } from '../db.js';
import { clientIp, jsonBody, rateLimit } from '../http.js';

// Endpoints for pages anyone can open without signing in.
export const publicRoutes = new Hono();

// was: record-nfc-tap. The NFC tag carries only the device's short id
// (crc32 of the Notecard UID, stored by the webhook from settings.qo), never
// its UUID; it is resolved here.
publicRoutes.post('/nfc-tap', rateLimit(30, 60_000), async (c) => {
  const { device_hash, flow_value, flow_unit, measurement_timestamp, user_agent, location } = await jsonBody(c);
  if (device_hash === undefined || device_hash === null || !Number.isInteger(Number(device_hash))) {
    throw new HTTPException(400, { message: 'device_hash is required' });
  }

  const [device] = await sql`select id from devices where nfc_short_id = ${Number(device_hash)} limit 1`;
  if (!device) {
    throw new HTTPException(404, { message: 'Unknown device' });
  }

  const [row] = await sql`
    select record_nfc_tap(
      ${device.id},
      ${typeof flow_value === 'number' ? flow_value : null},
      ${typeof flow_unit === 'string' ? flow_unit : 'L/min'},
      ${typeof measurement_timestamp === 'string' ? measurement_timestamp : new Date()},
      ${clientIp(c)},
      ${typeof user_agent === 'string' ? user_agent.slice(0, 500) : null},
      ${location && typeof location === 'object' ? sql.json(location) : null}
    ) as data`;
  return c.json({ success: true, data: row.data });
});
