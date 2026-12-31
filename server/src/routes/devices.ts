import { Hono } from 'hono';
import {
  badRequest,
  dateParam,
  deviceTenant,
  forbidden,
  notFound,
  optionalUuid,
  pick,
  tenantScope,
  UUID,
  uuidParam,
} from '../access.js';
import { type AppEnv, requireAdmin, requireUser, type Session } from '../auth.js';
import { sql } from '../db.js';
import { jsonBody } from '../http.js';
import { notehubConfigured } from '../notehub.js';
import { assignDevices, dropOtherTenantsSettings, syncDevice } from '../sync.js';

export const deviceRoutes = new Hono<AppEnv>();
deviceRoutes.use('*', requireUser);

// What each role may set. Tenants manage the devices in their fleet (the
// tenant screens add, rename, group, park and configure them); identity
// fields that tie a device to Notehub data are checked for clashes below.
const ADMIN_FIELDS = [
  'device_id', 'serial_number', 'name', 'location', 'coordinates', 'tenant_id', 'status',
  'firmware_version', 'notehub_device_uid', 'alias', 'fleet_group_id', 'alert_config',
  'notehub_config', 'nfc_enabled', 'public_view_enabled', 'parked', 'parked_at',
  'battery_present', 'battery_board', 'battery_level', 'signal_strength', 'install_date',
] as const;
const TENANT_FIELDS = [
  'device_id', 'serial_number', 'name', 'location', 'coordinates', 'notehub_device_uid',
  'alias', 'fleet_group_id', 'alert_config', 'notehub_config', 'parked', 'parked_at',
  'firmware_version',
] as const;
const TENANT_CREATE_FIELDS = [...TENANT_FIELDS, 'status', 'install_date', 'battery_level'] as const;

/** Runs a Notehub device sync without failing the request; returns a warning on failure. */
async function trySyncDevice(deviceId: string, operation: 'create' | 'delete'): Promise<string | undefined> {
  if (!notehubConfigured()) return undefined;
  try {
    await syncDevice(deviceId, operation);
    return undefined;
  } catch (error) {
    console.warn(`devices: Notehub ${operation} for ${deviceId} failed:`, error);
    return `Notehub sync failed: ${error instanceof Error ? error.message : error}`;
  }
}

/**
 * Rejects field values that would let a device take over another device's
 * data: the webhook matches incoming events by notehub_device_uid, and the
 * fleet group must belong to the device's tenant.
 */
async function checkFields(fields: Record<string, unknown>, deviceId: string | null, tenantId: string | null | undefined) {
  if (typeof fields.notehub_device_uid === 'string' && fields.notehub_device_uid) {
    const [clash] = await sql`
      select 1 from devices
      where notehub_device_uid = ${fields.notehub_device_uid}
        and id is distinct from ${deviceId}`;
    if (clash) badRequest('Another device already has this Notehub device UID');
  }
  if (fields.fleet_group_id !== undefined && fields.fleet_group_id !== null) {
    if (typeof fields.fleet_group_id !== 'string' || !UUID.test(fields.fleet_group_id)) {
      badRequest('fleet_group_id must be a UUID');
    }
    const [group] = await sql`select tenant_id from fleet_groups where id = ${fields.fleet_group_id}`;
    if (!group) badRequest('Fleet group not found');
    if (group.tenant_id !== tenantId) badRequest('Fleet group belongs to another tenant');
  }
}

// get_devices_with_status() adds the computed online status; deleted_at and
// deleted_by come from the table.
const withStatus = (tenantId: string | null) => sql`
  select s.*, d.deleted_at, d.deleted_by
  from get_devices_with_status(${tenantId}) s join devices d on d.id = s.id`;

async function loadDevice(id: string) {
  const [device] = await sql`${withStatus(null)} where s.id = ${id}`;
  if (!device) notFound('Device');
  return device;
}

// All devices with their computed online status, without deleted ones.
// Tenants get only theirs. Admins may filter with ?tenant_id=, and ask for
// ?deleted=only (the deleted devices) or ?deleted=include (all).
deviceRoutes.get('/', async (c) => {
  const session = c.var.session;
  const tenantId = tenantScope(session, optionalUuid(c.req.query('tenant_id'), 'tenant_id'));
  const deleted = session.role === 'admin' ? c.req.query('deleted') : undefined;
  if (deleted !== undefined && deleted !== 'only' && deleted !== 'include') {
    badRequest('deleted must be only or include');
  }
  return c.json(await sql`
    ${withStatus(tenantId ?? null)}
    ${deleted === 'include' ? sql`` : deleted === 'only' ? sql`where d.deleted_at is not null` : sql`where d.deleted_at is null`}
    order by s.created_at desc`);
});

deviceRoutes.get('/:id', async (c) => {
  const id = uuidParam(c.req.param('id'));
  await deviceTenant(c.var.session, id);
  return c.json(await loadDevice(id));
});

deviceRoutes.post('/', async (c) => {
  const session = c.var.session;
  const body = await jsonBody<Record<string, unknown>>(c);
  const fields = pick(body, session.role === 'admin' ? ADMIN_FIELDS : TENANT_CREATE_FIELDS);
  if (session.role === 'tenant') fields.tenant_id = session.rid;
  for (const required of ['device_id', 'serial_number', 'name'] as const) {
    if (typeof fields[required] !== 'string' || !(fields[required] as string).trim()) badRequest(`${required} is required`);
  }
  fields.location ??= 'Unknown Location';
  if (fields.tenant_id !== undefined && fields.tenant_id !== null) {
    optionalUuid(String(fields.tenant_id), 'tenant_id');
  }
  await checkFields(fields, null, fields.tenant_id as string | null | undefined);

  const [row] = await sql`insert into devices ${sql(fields)} returning id`;
  const warning = row && fields.notehub_device_uid && fields.tenant_id ? await trySyncDevice(row.id, 'create') : undefined;
  return c.json({ ...(await loadDevice(row.id)), ...(warning && { warning }) }, 201);
});

deviceRoutes.patch('/:id', async (c) => {
  const id = uuidParam(c.req.param('id'));
  const session = c.var.session;
  const tenantId = await deviceTenant(session, id);
  const body = await jsonBody<Record<string, unknown>>(c);
  const fields = pick(body, session.role === 'admin' ? ADMIN_FIELDS : TENANT_FIELDS);
  if (Object.keys(fields).length === 0) badRequest('Nothing to update');
  await checkFields(fields, id, 'tenant_id' in fields ? (fields.tenant_id as string | null) : tenantId);

  await sql.begin(async (tx) => {
    await tx`update devices set ${sql(fields)} where id = ${id}`;
    if ('tenant_id' in fields) await dropOtherTenantsSettings(tx, id, fields.tenant_id as string | null);
  });
  return c.json(await loadDevice(id));
});

// Marks the device deleted: hidden from its tenant, no alerts, but kept in
// Notehub and still storing readings, so an admin can restore it.
// ?permanent=true (admins only) removes it, its history and its Notehub
// device for good.
deviceRoutes.delete('/:id', async (c) => {
  const id = uuidParam(c.req.param('id'));
  const session = c.var.session;
  await deviceTenant(session, id);

  if (c.req.query('permanent') === 'true') {
    if (session.role !== 'admin') forbidden('Only admins can delete devices permanently');
    const warning = await trySyncDevice(id, 'delete');
    await sql`delete from devices where id = ${id}`;
    return c.json({ success: true, permanent: true, ...(warning && { warning }) });
  }

  await sql`
    update devices set deleted_at = now(), deleted_by = ${session.sub}
    where id = ${id} and deleted_at is null`;
  return c.json({ success: true, permanent: false });
});

deviceRoutes.post('/:id/restore', requireAdmin, async (c) => {
  const id = uuidParam(c.req.param('id'));
  await deviceTenant(c.var.session, id);
  await sql`update devices set deleted_at = null, deleted_by = null where id = ${id}`;
  return c.json(await loadDevice(id));
});

// Assigns devices to a tenant (tenant_id null: unassigns them) and moves them
// into the tenant's Notehub fleet. Was DeviceFleetAssignmentService in the browser.
deviceRoutes.post('/assign', requireAdmin, async (c) => {
  const { device_ids, tenant_id } = await jsonBody<{ device_ids?: unknown; tenant_id?: unknown }>(c);
  if (!Array.isArray(device_ids) || device_ids.length === 0 || !device_ids.every((d) => typeof d === 'string' && UUID.test(d))) {
    badRequest('device_ids must be a non-empty list of UUIDs');
  }
  if (tenant_id !== null && (typeof tenant_id !== 'string' || !UUID.test(tenant_id))) {
    badRequest('tenant_id must be a UUID or null');
  }
  if (tenant_id) {
    const [tenant] = await sql`select 1 from tenants where id = ${tenant_id}`;
    if (!tenant) notFound('Tenant');
  }
  const results = await assignDevices(device_ids as string[], tenant_id as string | null, notehubConfigured());
  return c.json({ results });
});

// --- Readings ----------------------------------------------------------------

/** Reads ?from= and ?to= (ISO dates); to defaults to now. */
function range(c: { req: { query(name: string): string | undefined } }) {
  const to = dateParam(c.req.query('to'), 'to', new Date());
  const from = dateParam(c.req.query('from'), 'from');
  if (from > to) badRequest('from must be before to');
  return { from, to };
}

async function assertReadable(session: Session, deviceId: string) {
  await deviceTenant(session, deviceId);
}

// Ambient temperature and humidity (env.qo) for one device.
deviceRoutes.get('/:id/env', async (c) => {
  const id = uuidParam(c.req.param('id'));
  await assertReadable(c.var.session, id);
  const { from, to } = range(c);
  return c.json(await sql`
    select timestamp, temperature_c, humidity_rh, temperature_min_c, temperature_max_c, temperature_avg_c,
           humidity_min_rh, humidity_max_rh, humidity_avg_rh, samples, period_s
    from device_env_data
    where device_id = ${id} and timestamp between ${from} and ${to}
    order by timestamp`);
});

// Measurement quality (quality.qo) for one device.
deviceRoutes.get('/:id/quality', async (c) => {
  const id = uuidParam(c.req.param('id'));
  await assertReadable(c.var.session, id);
  const { from, to } = range(c);
  return c.json(await sql`
    select timestamp, interval_cycles, interval_mean_score, interval_error_pct,
           interval_sub_amp, interval_sub_lock, interval_sub_rep, interval_sub_plaus, interval_missed_blocks,
           score_min, score_windowed, reason_dominant, missed_blocks
    from device_quality_data
    where device_id = ${id} and timestamp between ${from} and ${to}
    order by timestamp`);
});

// Flow readings across devices: ?device_id= for one device, otherwise all of
// the tenant's (an admin may give ?tenant_id=, or neither for every device).
export const readingRoutes = new Hono<AppEnv>();
readingRoutes.use('*', requireUser);

const MAX_READINGS = 200_000;

readingRoutes.get('/', async (c) => {
  const session = c.var.session;
  const { from, to } = range(c);
  const deviceId = optionalUuid(c.req.query('device_id'), 'device_id');
  const tenantId = tenantScope(session, optionalUuid(c.req.query('tenant_id'), 'tenant_id'));
  if (deviceId) await assertReadable(session, deviceId);
  if (!deviceId && !tenantId && session.role !== 'admin') forbidden();

  const rows = await sql`
    select dd.device_id, dd.timestamp, dd.flow_rate, dd.total_volume, dd.period_s, dd.battery_level
    from device_data dd
    ${deviceId
      ? sql`where dd.device_id = ${deviceId}`
      : tenantId
        ? sql`join devices d on d.id = dd.device_id where d.tenant_id = ${tenantId} and d.deleted_at is null`
        : sql`where true`}
      and dd.timestamp between ${from} and ${to}
    order by dd.timestamp
    limit ${MAX_READINGS + 1}`;
  if (rows.length > MAX_READINGS) badRequest(`More than ${MAX_READINGS} readings: choose a shorter period`);
  return c.json(rows);
});
