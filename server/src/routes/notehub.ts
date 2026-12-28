import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { type AppEnv, assertDeviceAccess, MIN_PASSWORD_LENGTH, requireAdmin, requireUser, setPassword } from '../auth.js';
import { sql } from '../db.js';
import { jsonBody } from '../http.js';
import { notehubConfigured, notehubFetch, projectPath } from '../notehub.js';
import { COMMAND_TYPES, type CommandType, fleetSync, runDeviceCommand, syncDevice, syncTenant } from '../sync.js';
import { trackProxyUsage } from '../usage.js';

export const notehubRoutes = new Hono<AppEnv>();

const OPERATIONS = ['create', 'update', 'delete'] as const;

function operationOf(body: { operation?: string }) {
  const operation = body.operation as typeof OPERATIONS[number];
  if (!OPERATIONS.includes(operation)) {
    throw new HTTPException(400, { message: `operation must be one of ${OPERATIONS.join(', ')}` });
  }
  return operation;
}

notehubRoutes.use('*', async (_c, next) => {
  if (!notehubConfigured()) {
    throw new HTTPException(503, { message: 'Notehub is not configured on the server' });
  }
  await next();
});

// was: tenant-sync
notehubRoutes.post('/tenants/:id/sync', requireAdmin, async (c) => {
  const operation = operationOf(await jsonBody(c));
  return c.json(await syncTenant(c.req.param('id'), operation));
});

// was: device-sync
notehubRoutes.post('/devices/:id/sync', requireAdmin, async (c) => {
  const operation = operationOf(await jsonBody(c));
  return c.json(await syncDevice(c.req.param('id'), operation));
});

// was: device-command. Tenants may change settings (environment variables)
// on their own devices; everything else is for admins.
notehubRoutes.post('/devices/:id/commands', requireUser, async (c) => {
  const deviceId = c.req.param('id');
  const { command_type, payload } = await jsonBody<{ command_type?: CommandType; payload?: any }>(c);
  if (!command_type || !COMMAND_TYPES.includes(command_type)) {
    throw new HTTPException(400, { message: `command_type must be one of ${COMMAND_TYPES.join(', ')}` });
  }
  const session = c.var.session;
  if (session.role !== 'admin' && command_type !== 'env_variable') {
    throw new HTTPException(403, { message: 'Admins only' });
  }
  await assertDeviceAccess(session, deviceId);
  const result = await runDeviceCommand(deviceId, command_type, payload);
  // Shown in the device list until the device reports its new version.
  if (command_type === 'firmware_update' && typeof payload?.firmware_version === 'string') {
    await sql`update devices set firmware_version = ${`${payload.firmware_version} (updating...)`} where id = ${deviceId}`;
  }
  return c.json(result);
});

// was: admin-sync-devices
notehubRoutes.on(['GET', 'POST'], '/fleet-sync', requireAdmin, async (c) => {
  const action = c.req.query('action') === 'sync' ? 'sync' : 'status';
  return c.json(await fleetSync(action));
});

// was: notehub-proxy. Passes admin requests through to the Notehub API with
// the server's credentials, limited to this project's endpoints.
notehubRoutes.all('/proxy/*', requireAdmin, async (c) => {
  const url = new URL(c.req.url);
  const path = url.pathname.slice(url.pathname.indexOf('/proxy/') + '/proxy'.length);
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    throw new HTTPException(400, { message: 'Malformed path' });
  }
  if (!path.startsWith(projectPath('/')) || decoded.includes('..')) {
    throw new HTTPException(403, { message: 'Only this project\'s Notehub endpoints are reachable' });
  }
  const method = c.req.method;
  const body = method === 'GET' || method === 'HEAD' ? undefined : await c.req.text();

  const response = await notehubFetch(`${path}${url.search}`, { method, body: body || undefined });
  const text = await response.text();
  trackProxyUsage('notehub-proxy', body?.length ?? 0, text.length).catch((error) =>
    console.error('notehub-proxy: usage tracking failed:', error));

  return new Response(text, {
    status: response.status,
    headers: { 'Content-Type': response.headers.get('content-type') ?? 'application/json' },
  });
});

export const adminRoutes = new Hono<AppEnv>();

// was: admin-reset-password
adminRoutes.post('/tenants/:id/password', requireAdmin, async (c) => {
  const { newPassword } = await jsonBody<{ newPassword?: string }>(c);
  if (typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD_LENGTH) {
    throw new HTTPException(400, { message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters long` });
  }
  const [tenant] = await sql`select user_id from tenants where id = ${c.req.param('id')}`;
  if (!tenant?.user_id) {
    throw new HTTPException(404, { message: 'Tenant not found' });
  }
  await setPassword(tenant.user_id, newPassword);
  return c.json({ success: true, message: 'Password updated successfully' });
});
