import { Hono } from 'hono';
import {
  assertTenant,
  badRequest,
  dateParam,
  deviceTenant,
  notFound,
  optionalUuid,
  pick,
  tenantScope,
  UUID,
  uuidParam,
} from '../access.js';
import { type AppEnv, requireAdmin, requireUser } from '../auth.js';
import { sql } from '../db.js';
import { jsonBody } from '../http.js';

// --- Alerts ------------------------------------------------------------------

export const alertRoutes = new Hono<AppEnv>();
alertRoutes.use('*', requireUser);

/** 404 if the alert does not exist, 403 if it is on another tenant's device. */
async function alertAccess(session: AppEnv['Variables']['session'], id: string) {
  const [alert] = await sql`
    select d.tenant_id, d.deleted_at from alerts a left join devices d on d.id = a.device_id where a.id = ${id}`;
  if (!alert || (session.role === 'tenant' && alert.deleted_at)) notFound('Alert');
  assertTenant(session, alert.tenant_id);
}

// Newest first, each with its device ({ id, device_id, name, tenant_id }) as
// the Supabase query embedded it. Tenants get only their devices' alerts.
alertRoutes.get('/', async (c) => {
  const tenantId = tenantScope(c.var.session, optionalUuid(c.req.query('tenant_id'), 'tenant_id'));
  return c.json(await sql`
    select a.*, json_build_object('id', d.id, 'device_id', d.device_id, 'name', d.name, 'tenant_id', d.tenant_id) as devices
    from alerts a
    join devices d on d.id = a.device_id
    where d.deleted_at is null
      ${tenantId ? sql`and d.tenant_id = ${tenantId}` : sql``}
    order by a.created_at desc`);
});

alertRoutes.post('/:id/resolve', async (c) => {
  const id = uuidParam(c.req.param('id'));
  await alertAccess(c.var.session, id);
  const [alert] = await sql`
    update alerts set resolved = true, resolved_at = now() where id = ${id} returning *`;
  return c.json(alert);
});

alertRoutes.delete('/:id', async (c) => {
  const id = uuidParam(c.req.param('id'));
  await alertAccess(c.var.session, id);
  await sql`delete from alerts where id = ${id}`;
  return c.json({ success: true });
});

// --- Fleet groups (the tenant's own grouping of its devices) -----------------

export const fleetGroupRoutes = new Hono<AppEnv>();
fleetGroupRoutes.use('*', requireUser);

const GROUP_FIELDS = ['name', 'description', 'color'] as const;

async function groupTenant(session: AppEnv['Variables']['session'], id: string): Promise<string> {
  const [group] = await sql`select tenant_id from fleet_groups where id = ${id}`;
  if (!group) notFound('Fleet group');
  assertTenant(session, group.tenant_id);
  return group.tenant_id;
}

fleetGroupRoutes.get('/', async (c) => {
  const tenantId = tenantScope(c.var.session, optionalUuid(c.req.query('tenant_id'), 'tenant_id'));
  return c.json(await sql`
    select * from fleet_groups
    ${tenantId ? sql`where tenant_id = ${tenantId}` : sql``}
    order by name`);
});

fleetGroupRoutes.post('/', async (c) => {
  const session = c.var.session;
  const body = await jsonBody<Record<string, unknown>>(c);
  const fields = pick(body, GROUP_FIELDS);
  if (typeof fields.name !== 'string' || !fields.name.trim()) badRequest('name is required');
  const tenantId = session.role === 'tenant' ? session.rid : body.tenant_id;
  if (typeof tenantId !== 'string' || !UUID.test(tenantId)) badRequest('tenant_id must be a UUID');
  const [group] = await sql`insert into fleet_groups ${sql({ ...fields, tenant_id: tenantId })} returning *`;
  return c.json(group, 201);
});

fleetGroupRoutes.patch('/:id', async (c) => {
  const id = uuidParam(c.req.param('id'));
  await groupTenant(c.var.session, id);
  const fields = pick(await jsonBody(c), GROUP_FIELDS);
  if (Object.keys(fields).length === 0) badRequest('Nothing to update');
  const [group] = await sql`
    update fleet_groups set ${sql({ ...fields, updated_at: new Date() })} where id = ${id} returning *`;
  return c.json(group);
});

// Its devices stay, ungrouped (devices.fleet_group_id is set null).
fleetGroupRoutes.delete('/:id', async (c) => {
  const id = uuidParam(c.req.param('id'));
  await groupTenant(c.var.session, id);
  await sql`delete from fleet_groups where id = ${id}`;
  return c.json({ success: true });
});

// --- Leak detection settings -------------------------------------------------
// One row per tenant with device_id null (the tenant's defaults), plus
// optional per-device rows that override them.

export const leakSettingRoutes = new Hono<AppEnv>();
leakSettingRoutes.use('*', requireUser);

const LEAK_FIELDS = [
  'enabled', 'flow_duration_threshold', 'min_flow_rate_threshold', 'no_flow_enabled',
  'no_flow_duration_threshold', 'max_flow_rate_threshold',
] as const;

// ?tenant_id= (admins; tenants always get their own) and/or ?device_id=.
leakSettingRoutes.get('/', async (c) => {
  const session = c.var.session;
  const deviceId = optionalUuid(c.req.query('device_id'), 'device_id');
  if (deviceId) await deviceTenant(session, deviceId);
  const tenantId = tenantScope(session, optionalUuid(c.req.query('tenant_id'), 'tenant_id'));
  if (!tenantId && !deviceId) badRequest('tenant_id or device_id is required');
  return c.json(await sql`
    select * from leak_detection_settings
    where ${tenantId ? sql`tenant_id = ${tenantId}` : sql`true`}
      and ${deviceId ? sql`device_id = ${deviceId}` : sql`true`}
    order by device_id nulls first`);
});

// Creates or updates the row for { tenant_id, device_id } (device_id null:
// the tenant's defaults). Fields left out keep their value, or on a new row
// the tenant's defaults, then the table's.
leakSettingRoutes.put('/', async (c) => {
  const session = c.var.session;
  const body = await jsonBody<Record<string, unknown>>(c);
  const deviceId = body.device_id === null || body.device_id === undefined ? null : String(body.device_id);
  if (deviceId !== null && !UUID.test(deviceId)) badRequest('device_id must be a UUID or null');

  let tenantId: string;
  if (deviceId) {
    const owner = await deviceTenant(session, deviceId);
    if (!owner) badRequest('The device has no tenant');
    tenantId = owner;
  } else {
    const requested = session.role === 'tenant' ? session.rid : body.tenant_id;
    if (typeof requested !== 'string' || !UUID.test(requested)) badRequest('tenant_id must be a UUID');
    tenantId = requested;
  }
  const fields = pick(body, LEAK_FIELDS);

  const row = await sql.begin(async (tx) => {
    const [existing] = await tx`
      select id from leak_detection_settings
      where tenant_id = ${tenantId} and device_id is not distinct from ${deviceId}
      for update`;
    if (existing) {
      if (Object.keys(fields).length === 0) {
        return (await tx`select * from leak_detection_settings where id = ${existing.id}`)[0];
      }
      return (await tx`
        update leak_detection_settings set ${tx({ ...fields, updated_at: new Date() })}
        where id = ${existing.id} returning *`)[0];
    }
    const [defaults] = deviceId
      ? await tx`select ${tx(LEAK_FIELDS as unknown as string[])} from leak_detection_settings
                 where tenant_id = ${tenantId} and device_id is null`
      : [];
    return (await tx`
      insert into leak_detection_settings ${tx({ ...(defaults ?? {}), ...fields, tenant_id: tenantId, device_id: deviceId })}
      returning *`)[0];
  });
  return c.json(row);
});

// --- Data usage statistics (admin) -------------------------------------------
// The raw daily rows overlapping ?from..?to (today's row included, which
// the Supabase queries left out); the admin screens add them up as before.

export const usageRoutes = new Hono<AppEnv>();
usageRoutes.use('*', requireAdmin);

function usageRange(c: { req: { query(name: string): string | undefined } }) {
  const to = dateParam(c.req.query('to'), 'to', new Date());
  const from = dateParam(c.req.query('from'), 'from');
  return { from, to };
}

usageRoutes.get('/devices', async (c) => {
  const { from, to } = usageRange(c);
  const deviceId = c.req.query('device_id');
  return c.json(await sql`
    select * from device_data_usage
    where period_start < ${to} and period_end > ${from}
      ${deviceId ? sql`and device_id = ${deviceId}` : sql``}
    order by period_start`);
});

usageRoutes.get('/webhooks', async (c) => {
  const { from, to } = usageRange(c);
  return c.json(await sql`
    select * from webhook_usage where period_start < ${to} and period_end > ${from} order by period_start`);
});

usageRoutes.get('/proxy', async (c) => {
  const { from, to } = usageRange(c);
  return c.json(await sql`
    select * from proxy_usage where period_start < ${to} and period_end > ${from} order by period_start`);
});
