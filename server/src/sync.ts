import { HTTPException } from 'hono/http-exception';
import type { TransactionSql } from 'postgres';
import { sql } from './db.js';
import { notehubFetch, notehubJson, NotehubError, projectPath } from './notehub.js';

// Keeps Notehub in step with the portal: one Notehub fleet per tenant, devices
// in their tenant's fleet, and commands (firmware, environment variables)
// sent to devices. Ports of the tenant-sync, device-sync, device-command and
// admin-sync-devices Supabase functions; they now read what they sync from
// the database instead of trusting the request body.

type Operation = 'create' | 'update' | 'delete';

function notFound(what: string): never {
  throw new HTTPException(404, { message: `${what} not found` });
}

async function createFleet(tenantId: string, label: string): Promise<string> {
  const fleet = await notehubJson<{ uid: string }>(projectPath('/fleets'), { method: 'POST', body: { label } });
  await sql`update tenants set notehub_fleet_uid = ${fleet.uid} where id = ${tenantId}`;
  return fleet.uid;
}

export async function syncTenant(tenantId: string, operation: Operation) {
  if (operation === 'delete') {
    // Notehub has no fleet deletion through this API.
    return { success: true, message: 'Fleet remains in Notehub (manual cleanup required).' };
  }
  const [tenant] = await sql`select company, notehub_fleet_uid from tenants where id = ${tenantId}`;
  if (!tenant) notFound('Tenant');

  if (operation === 'create' || !tenant.notehub_fleet_uid) {
    const fleetUid = await createFleet(tenantId, tenant.company);
    return { success: true, fleet_uid: fleetUid, operation: 'created' };
  }
  await notehubJson(projectPath(`/fleets/${encodeURIComponent(tenant.notehub_fleet_uid)}`), {
    method: 'PUT',
    body: { label: tenant.company },
  });
  return { success: true, fleet_uid: tenant.notehub_fleet_uid, operation: 'updated' };
}

export async function syncDevice(deviceId: string, operation: Operation) {
  const [device] = await sql`select notehub_device_uid, tenant_id from devices where id = ${deviceId}`;
  if (!device) notFound('Device');
  if (!device.notehub_device_uid) {
    return { success: true, message: 'Device has no Notehub UID, nothing to sync' };
  }
  const devicePath = projectPath(`/devices/${encodeURIComponent(device.notehub_device_uid)}`);

  if (operation === 'delete') {
    const response = await notehubFetch(devicePath, { method: 'DELETE' });
    if (!response.ok && response.status !== 404) {
      throw new NotehubError(`Failed to delete device: ${response.status}`, response.status, await response.text());
    }
    return { success: true, operation: 'deleted' };
  }

  if (!device.tenant_id) {
    return { success: true, message: 'Device has no tenant, skipping Notehub sync' };
  }
  const [tenant] = await sql`select company, notehub_fleet_uid from tenants where id = ${device.tenant_id}`;
  if (!tenant) notFound('Tenant');
  const fleetUid = tenant.notehub_fleet_uid ?? (await createFleet(device.tenant_id, tenant.company));

  const response = await notehubFetch(devicePath, { method: 'PUT', body: { fleet_uids: [fleetUid] } });
  if (response.status === 404) {
    return { success: true, message: 'Device not yet in Notehub, will sync when it connects' };
  }
  if (!response.ok) {
    throw new NotehubError(`Failed to update device: ${response.status}`, response.status, await response.text());
  }
  return { success: true, fleet_uid: fleetUid, operation: operation === 'create' ? 'created' : 'updated' };
}

export const COMMAND_TYPES = ['firmware_update', 'env_variable', 'fleet_assign', 'sync_device'] as const;
export type CommandType = typeof COMMAND_TYPES[number];

async function executeCommand(notehubDeviceUid: string, type: CommandType, payload: any): Promise<unknown> {
  const devicePath = projectPath(`/devices/${encodeURIComponent(notehubDeviceUid)}`);
  switch (type) {
    case 'firmware_update':
      await notehubJson(`${devicePath}/dfu`, { method: 'POST', body: { version: payload.firmware_version } });
      return { firmware_version: payload.firmware_version };

    case 'env_variable': {
      await notehubJson(`${devicePath}/environment_variables`, {
        method: 'PUT',
        body: { environment_variables: payload.variables },
      });
      // Ask the device to apply the change on its next sync. Best effort: the
      // variables are set either way.
      const signal = await notehubFetch(`${devicePath}/signal`, {
        method: 'POST',
        body: { when: 0, body: { apply: true } },
      });
      if (!signal.ok) {
        console.warn(`device-command: apply signal failed (non-fatal): ${signal.status} ${await signal.text()}`);
      }
      return { variables: payload.variables, apply_signal_sent: signal.ok };
    }

    case 'fleet_assign':
      await notehubJson(devicePath, { method: 'PUT', body: { fleet_uids: [payload.fleet_uid] } });
      return { fleet_uid: payload.fleet_uid };

    case 'sync_device':
      return { synced_at: new Date().toISOString(), device_data: await notehubJson(devicePath) };
  }
}

/**
 * Records a device_commands row and runs it against Notehub, as the frontend
 * and the device-command function did together before. The row ends up
 * completed (with the result) or failed (with the error).
 */
export async function runDeviceCommand(deviceId: string, type: CommandType, payload: any) {
  const [device] = await sql`select notehub_device_uid from devices where id = ${deviceId}`;
  if (!device) notFound('Device');
  if (!device.notehub_device_uid) {
    throw new HTTPException(400, { message: 'Device has no Notehub UID' });
  }

  const [command] = await sql`
    insert into device_commands (device_id, command_type, payload, status)
    values (${deviceId}, ${type}, ${sql.json(payload ?? {})}, 'processing')
    returning id`;

  try {
    const result = await executeCommand(device.notehub_device_uid, type, payload ?? {});
    await sql`
      update device_commands
      set status = 'completed', result = ${sql.json(result as any)}, completed_at = now()
      where id = ${command.id}`;
    return { success: true, command_id: command.id, result };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await sql`
      update device_commands set status = 'failed', error_message = ${message}, completed_at = now()
      where id = ${command.id}`;
    throw new HTTPException(502, { message: `Command execution failed: ${message}` });
  }
}

interface NotehubDevice {
  uid: string;
  serial_number: string;
  last_activity: string;
  voltage?: number;
  bars?: number;
}

async function allNotehubDevices(): Promise<NotehubDevice[]> {
  const devices: NotehubDevice[] = [];
  // Notehub pages the list (50 per page by default).
  for (let page = 1; page <= 200; page++) {
    const data = await notehubJson<{ devices?: NotehubDevice[]; has_more?: boolean }>(
      projectPath(`/devices?pageNum=${page}`),
    );
    devices.push(...(data.devices ?? []));
    if (!data.has_more) break;
  }
  return devices;
}

/**
 * Compares the portal's devices with Notehub's. action "status" reports
 * synced, orphaned (gone from Notehub) and unregistered (only in Notehub)
 * devices; "sync" also copies last activity, battery and signal from Notehub
 * where Notehub has newer data.
 */
export async function fleetSync(action: 'status' | 'sync') {
  const notehubDevices = await allNotehubDevices();
  const portalDevices = await sql`select id, name, notehub_device_uid, last_seen from devices`;

  const notehubByUid = new Map(notehubDevices.map((d) => [d.uid, d]));
  const portalUids = new Set(portalDevices.map((d) => d.notehub_device_uid).filter(Boolean));

  const synced = portalDevices.filter((d) => d.notehub_device_uid && notehubByUid.has(d.notehub_device_uid));
  const orphaned = portalDevices.filter((d) => d.notehub_device_uid && !notehubByUid.has(d.notehub_device_uid));
  const unregistered = notehubDevices.filter((d) => !portalUids.has(d.uid));

  if (action === 'sync') {
    let updated = 0;
    for (const device of synced) {
      const remote = notehubByUid.get(device.notehub_device_uid)!;
      if (!remote.last_activity) continue;
      const lastActivity = new Date(remote.last_activity);
      if (device.last_seen && lastActivity <= new Date(device.last_seen)) continue;

      const hoursSince = (Date.now() - lastActivity.getTime()) / 3_600_000;
      const updates: Record<string, unknown> = {
        last_seen: lastActivity,
        status: hoursSince < 24 ? 'online' : 'offline',
      };
      if (remote.voltage) {
        updates.battery_level = Math.round(Math.min(100, Math.max(0, ((remote.voltage - 3.0) / (4.2 - 3.0)) * 100)));
      }
      if (remote.bars !== undefined) {
        updates.signal_strength = remote.bars;
      }
      try {
        await sql`update devices set ${sql(updates)} where id = ${device.id}`;
        updated++;
      } catch (error) {
        console.error(`admin-sync: updating device ${device.id} failed:`, error);
      }
    }
    return {
      success: true,
      action: 'sync',
      updated,
      total: synced.length,
      orphaned: orphaned.length,
      unregistered: unregistered.length,
    };
  }

  return {
    success: true,
    action: 'status',
    totalDevices: portalDevices.length,
    syncedDevices: synced.length,
    orphanedDevices: orphaned.map((d) => ({ id: d.id, name: d.name, notehub_device_uid: d.notehub_device_uid })),
    unregisteredDevices: unregistered.map((d) => ({
      uid: d.uid,
      serial_number: d.serial_number,
      last_activity: d.last_activity,
    })),
    lastSync: new Date().toISOString(),
  };
}

// --- Assigning devices to tenants --------------------------------------------
// Port of the browser-side DeviceFleetAssignmentService: a device belongs to
// exactly one Notehub fleet, its tenant's, or "Unassigned" without a tenant.

interface Fleet {
  uid: string;
  label: string;
}

async function fleetByLabel(label: string): Promise<string> {
  const { fleets = [] } = await notehubJson<{ fleets?: Fleet[] }>(projectPath('/fleets'));
  const existing = fleets.find((f) => f.label === label);
  if (existing) return existing.uid;
  const created = await notehubJson<Fleet>(projectPath('/fleets'), { method: 'POST', body: { label } });
  return created.uid;
}

/** The tenant's fleet: stored on the tenant, else found by company name or created, then stored. */
async function tenantFleet(tenantId: string): Promise<string> {
  const [tenant] = await sql`select company, notehub_fleet_uid from tenants where id = ${tenantId}`;
  if (!tenant) notFound('Tenant');
  if (tenant.notehub_fleet_uid) return tenant.notehub_fleet_uid;
  const uid = await fleetByLabel(tenant.company);
  await sql`update tenants set notehub_fleet_uid = ${uid} where id = ${tenantId}`;
  return uid;
}

/** Moves a Notehub device out of all its fleets and into `fleetUid`. */
async function moveToFleet(notehubDeviceUid: string, fleetUid: string): Promise<void> {
  const devicePath = projectPath(`/devices/${encodeURIComponent(notehubDeviceUid)}`);
  const device = await notehubJson<{ fleet_uids?: string[] }>(devicePath);
  const current = (device.fleet_uids ?? []).filter((uid) => uid !== fleetUid);
  if (current.length > 0) {
    await notehubJson(`${devicePath}/fleets`, { method: 'DELETE', body: { fleet_uids: current } });
  }
  if (!(device.fleet_uids ?? []).includes(fleetUid)) {
    await notehubJson(`${devicePath}/fleets`, { method: 'PUT', body: { fleet_uids: [fleetUid] } });
  }
}

export interface AssignResult {
  deviceId: string;
  success: boolean;
  error?: string;
}

/**
 * Sets the devices' tenant (null: unassign) and moves each into the matching
 * Notehub fleet. The database change always happens; a Notehub failure is
 * reported per device, as before.
 */
/**
 * After a device changes tenant: takes it out of a fleet group that belongs to
 * another tenant, and deletes the device-specific leak settings that other
 * tenants made for it. Its readings, usage and NFC taps are history and stay.
 */
export async function dropOtherTenantsSettings(tx: TransactionSql, deviceId: string, tenantId: string | null) {
  await tx`
    update devices d set fleet_group_id = null
    from fleet_groups g
    where d.id = ${deviceId} and g.id = d.fleet_group_id
      and g.tenant_id is distinct from ${tenantId}`;
  await tx`
    delete from leak_detection_settings
    where device_id = ${deviceId} and tenant_id is distinct from ${tenantId}`;
}

export async function assignDevices(deviceIds: string[], tenantId: string | null, useNotehub: boolean): Promise<AssignResult[]> {
  let fleetUid: string | null = null;
  let fleetError: string | undefined;
  if (useNotehub) {
    try {
      fleetUid = tenantId ? await tenantFleet(tenantId) : await fleetByLabel('Unassigned');
    } catch (error) {
      fleetError = error instanceof Error ? error.message : String(error);
      console.error('assign: preparing the Notehub fleet failed:', error);
    }
  }

  const results: AssignResult[] = [];
  for (const deviceId of deviceIds) {
    // Assigning a deleted device puts it back into use.
    const device = await sql.begin(async (tx) => {
      const [row] = await tx`
        update devices set tenant_id = ${tenantId}, deleted_at = null, deleted_by = null
        where id = ${deviceId} returning notehub_device_uid`;
      if (row) await dropOtherTenantsSettings(tx, deviceId, tenantId);
      return row;
    });
    if (!device) {
      results.push({ deviceId, success: false, error: 'Device not found' });
      continue;
    }
    if (!useNotehub || !device.notehub_device_uid) {
      results.push({ deviceId, success: true });
      continue;
    }
    if (!fleetUid) {
      results.push({ deviceId, success: false, error: `Saved, but Notehub fleet unavailable: ${fleetError}` });
      continue;
    }
    try {
      await moveToFleet(device.notehub_device_uid, fleetUid);
      results.push({ deviceId, success: true });
    } catch (error) {
      results.push({ deviceId, success: false, error: `Saved, but Notehub move failed: ${error instanceof Error ? error.message : error}` });
    }
  }
  return results;
}
