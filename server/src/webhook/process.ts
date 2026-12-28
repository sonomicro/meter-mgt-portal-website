import { sql } from '../db.js';
import { trackDeviceUsage, trackWebhookUsage } from '../usage.js';
import type { NotehubEvent } from './payload.js';
import { ALARM_CODES, qualityInterval, type QualityCounters } from './quality.js';

// Stores one Notehub event. A port of the Supabase notehub-webhook function:
// the same tables, columns and rules. As there, only a failure to find the
// device or to store flow data fails the call (so Notehub retries it, and the
// unique (device_id, notehub_event) indexes drop the repeat); other updates
// are logged and skipped.

interface DeviceRow {
  id: string;
  name: string;
  tenant_id: string | null;
  battery_present: boolean | null;
  parked: boolean | null;
}

export class WebhookError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function step(label: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    console.error(`notehub-webhook: ${label} failed:`, error);
  }
}

async function updateDevice(id: string, fields: Record<string, unknown>): Promise<void> {
  if (Object.keys(fields).length === 0) return;
  await sql`update devices set ${sql(fields)} where id = ${id}`;
}

function coordinates(lat: number, lon: number) {
  return sql.json({ lat, lon });
}

async function findOrRegisterDevice(event: NotehubEvent): Promise<DeviceRow> {
  // A device deleted in the portal is treated as parked: its readings are
  // still stored, but it raises no alerts.
  const [found] = await sql<DeviceRow[]>`
    select id, name, tenant_id, battery_present, (parked or deleted_at is not null) as parked
    from devices where notehub_device_uid = ${event.device} limit 1`;
  if (found) return found;

  // Auto-register devices that appear in Notehub; an admin assigns the tenant.
  console.log(`notehub-webhook: unknown device ${event.device}, auto-registering`);
  try {
    const [created] = await sql<DeviceRow[]>`
      insert into devices ${sql({
        device_id: event.device.substring(0, 20),
        serial_number: event.device,
        name: `Auto-registered ${event.device.substring(0, 8)}`,
        location: event.where_location || 'Unknown Location',
        coordinates: event.where_lat && event.where_lon ? coordinates(event.where_lat, event.where_lon) : null,
        notehub_device_uid: event.device,
        status: 'online',
        firmware_version: '1.0.0',
        tenant_id: null,
      })}
      returning id, name, tenant_id, battery_present, parked`;
    return created;
  } catch (error) {
    console.error('notehub-webhook: auto-registration failed:', error);
    throw new WebhookError('Device not registered and auto-registration failed', 404);
  }
}

export async function processNotehubEvent(event: NotehubEvent, payloadBytes: number) {
  if (!event || typeof event.device !== 'string' || typeof event.when !== 'number') {
    throw new WebhookError('Not a Notehub event (device and when are required)', 400);
  }

  let device: DeviceRow;
  try {
    device = await findOrRegisterDevice(event);
  } catch (error) {
    if (error instanceof WebhookError) throw error;
    console.error('notehub-webhook: device lookup failed:', error);
    throw new WebhookError('Database error finding device', 500);
  }

  const body = event.body ?? {};
  const timestamp = new Date(event.when * 1000);

  if ((event.file === 'sensors.qo' || event.file === 'data.qo') && event.body) {
    // Current firmware sends flow_sensor_1_*; older firmware flat PascalCase
    // keys. The totalizer is the volume since the previous accepted note, so
    // record_flow_note() adds it to devices.total_usage, once per Notehub event.
    try {
      await sql`select record_flow_note(
        ${device.id}, ${timestamp},
        ${body.flow_sensor_1_volume_flow_rate ?? body.VolumeFlowRate ?? 0},
        ${body.flow_sensor_1_totalizer ?? body.Totalizer ?? 0},
        ${body.flow_sensor_1_period_s ?? null},
        ${event.event || null})`;
    } catch (error) {
      console.error('notehub-webhook: storing flow data failed:', error);
      throw new WebhookError('Failed to store device data', 500);
    }

    const updates: Record<string, unknown> = {};
    if (body.battery_level !== undefined && device.battery_present == null) {
      updates.battery_level = body.battery_level;
    }
    if (body.bars !== undefined) {
      updates.signal_strength = body.bars;
    }
    if (event.where_lat && event.where_lon) {
      updates.coordinates = coordinates(event.where_lat, event.where_lon);
      if (event.where_location) updates.location = event.where_location;
    }
    await step('device update after flow data', () => updateDevice(device.id, updates));
  }

  await step('device usage tracking', () => trackDeviceUsage(event.device, device.tenant_id, payloadBytes));
  await step('webhook usage tracking', () => trackWebhookUsage('notehub-webhook', payloadBytes));

  if (event.file === '_health.qo') {
    // Battery level from the Notecard supply voltage (3.3 V = 100 %, 2.7 V = 0 %),
    // until the firmware reports battery presence itself (battery.qo).
    let batteryLevel = body.battery_level;
    if (!batteryLevel && body.voltage) {
      batteryLevel = Math.max(0, Math.min(100, Math.round(((body.voltage - 2.7) / (3.3 - 2.7)) * 100)));
    }
    const updates: Record<string, unknown> = {
      status: 'online',
      last_seen: timestamp,
      ...(device.battery_present == null && batteryLevel !== undefined && { battery_level: batteryLevel }),
    };

    if (body.bars !== undefined) {
      updates.signal_strength = body.bars;
      if (body.bars <= 1 && !device.parked) {
        await step('low signal alert', () => sql`
          insert into alerts (device_id, type, message, severity, created_at)
          values (${device.id}, 'low_signal',
                  ${`Low signal strength detected: ${body.bars} bar${body.bars === 1 ? '' : 's'}`},
                  ${body.bars === 0 ? 'high' : 'medium'}, ${timestamp})`);
      }
    }
    await step('device health update', () => updateDevice(device.id, updates));
  }

  // App-level battery telemetry (battery_controller.c battery.qo)
  if (event.file === 'battery.qo' && (body.battery_present !== undefined || body.battery_soc_pct !== undefined)) {
    const battery: Record<string, unknown> = body.battery_present !== undefined
      ? {
          battery_present: body.battery_present,
          battery_board: body.battery_board ?? null,
          battery_level: body.battery_soc_pct ?? null,
          battery_voltage_mv: body.battery_voltage_mv ?? null,
        }
      : {
          battery_level: body.battery_soc_pct,
          ...(body.battery_voltage_mv !== undefined && { battery_voltage_mv: body.battery_voltage_mv }),
        };
    await step('device battery update', () =>
      updateDevice(device.id, { status: 'online', last_seen: timestamp, ...battery }));
  }

  // Ambient temperature/humidity (env_controller.c env.qo). The snapshot is
  // omitted when env_valid is false (no sensor, or a failed read): keep the
  // last good reading rather than overwrite it. The period statistics are
  // stored whenever the period had samples.
  const envSnapshot = body.env_valid === true &&
    body.env_temperature_c !== undefined && body.env_humidity_rh !== undefined;
  const envPeriod = (body.env_samples ?? 0) > 0;
  if (event.file === 'env.qo' && (envSnapshot || envPeriod)) {
    await step('env data insert', () => sql`
      insert into device_env_data ${sql({
        device_id: device.id,
        timestamp,
        temperature_c: envSnapshot ? body.env_temperature_c : null,
        humidity_rh: envSnapshot ? body.env_humidity_rh : null,
        temperature_min_c: body.env_temperature_min_c ?? null,
        temperature_max_c: body.env_temperature_max_c ?? null,
        temperature_avg_c: body.env_temperature_avg_c ?? null,
        humidity_min_rh: body.env_humidity_min_rh ?? null,
        humidity_max_rh: body.env_humidity_max_rh ?? null,
        humidity_avg_rh: body.env_humidity_avg_rh ?? null,
        samples: body.env_samples ?? null,
        period_s: body.env_period_s ?? null,
        notehub_event: event.event || null,
      })}
      on conflict (device_id, notehub_event) do nothing`);

    await step('device env update', () => updateDevice(device.id, {
      ...(envSnapshot && {
        ambient_temperature_c: body.env_temperature_c,
        ambient_humidity_rh: body.env_humidity_rh,
      }),
      env_updated_at: timestamp,
      last_seen: timestamp,
    }));
  }

  // Firmware health (health_controller.c health.qo): the version string the
  // firmware itself reports replaces whatever was entered at registration.
  if (event.file === 'health.qo') {
    const updates: Record<string, unknown> = { health_updated_at: timestamp, last_seen: timestamp };
    if (body.health_fw_version) updates.firmware_version = body.health_fw_version;
    if (body.health_uptime_ms !== undefined) updates.uptime_s = Math.floor(body.health_uptime_ms / 1000);
    if (body.health_reset_cause !== undefined) updates.last_reset_cause = body.health_reset_cause;
    await step('device firmware health update', () => updateDevice(device.id, updates));

    // Firmware before 2.7.0 sent data.qo volumes 60x too low (L/min integrated
    // as L/h); record_flow_note() scales them until the device reports a fixed
    // version, counted from its boot.
    const fwVersion = body.health_fw_version;
    if (fwVersion) {
      const bootTime = new Date(event.when * 1000 - (body.health_uptime_ms ?? 0));
      await step('mark device firmware', () =>
        sql`select mark_device_firmware(${device.id}, ${fwVersion}, ${bootTime})`);
    }
  }

  // Measurement quality (quality_soak_controller.c quality.qo). The counters
  // are cumulative since boot or a soak reset, so the interval values come
  // from the difference to the previous note; after a reboot/reset (cycles
  // went down, or reset_count changed) the note's own totals are the interval.
  if (event.file === 'quality.qo' && body.quality_soak_cycles !== undefined) {
    await step('quality data', async () => {
      const cur: QualityCounters = {
        cycles: body.quality_soak_cycles ?? 0,
        error_cycles: body.quality_soak_error_cycles ?? 0,
        warmup_cycles: body.quality_soak_warmup_cycles ?? 0,
        score_sum: body.quality_soak_score_sum ?? 0,
        reset_count: body.quality_soak_reset_count ?? null,
        sub_amp_sum: body.quality_soak_sub_amp_sum ?? null,
        sub_lock_sum: body.quality_soak_sub_lock_sum ?? null,
        sub_rep_sum: body.quality_soak_sub_rep_sum ?? null,
        sub_plaus_sum: body.quality_soak_sub_plaus_sum ?? null,
        missed_blocks: body.quality_soak_missed_blocks ?? null,
      };

      // bigint columns arrive as strings: read them back as numbers.
      const [prevRow] = await sql`
        select cycles::float8, error_cycles::float8, warmup_cycles::float8, score_sum::float8,
               reset_count, sub_amp_sum::float8, sub_lock_sum::float8, sub_rep_sum::float8,
               sub_plaus_sum::float8, missed_blocks::float8
        from device_quality_data
        where device_id = ${device.id} and timestamp < ${timestamp}
        order by timestamp desc limit 1`;
      const interval = qualityInterval(cur, (prevRow as QualityCounters | undefined) ?? null);

      await sql`
        insert into device_quality_data ${sql({
          device_id: device.id,
          timestamp,
          ...cur,
          score_min: body.quality_soak_score_min ?? null,
          score_windowed: body.quality_soak_score_windowed ?? null,
          amp_recent_mean: body.quality_soak_amp_recent_mean ?? null,
          reason_dominant: body.quality_soak_reason_dominant ?? null,
          stream_on: body.quality_soak_stream_on ?? null,
          sub_amp_min: body.quality_soak_sub_amp_min ?? null,
          sub_lock_min: body.quality_soak_sub_lock_min ?? null,
          sub_rep_min: body.quality_soak_sub_rep_min ?? null,
          sub_plaus_min: body.quality_soak_sub_plaus_min ?? null,
          family_amp_hits: body.quality_soak_family_amp_hits ?? null,
          family_lock_hits: body.quality_soak_family_lock_hits ?? null,
          family_rep_hits: body.quality_soak_family_rep_hits ?? null,
          family_plaus_hits: body.quality_soak_family_plaus_hits ?? null,
          interval_cycles: interval.cycles,
          interval_mean_score: interval.meanScore,
          interval_error_pct: interval.errorPct,
          interval_sub_amp: interval.sub.amp,
          interval_sub_lock: interval.sub.lock,
          interval_sub_rep: interval.sub.rep,
          interval_sub_plaus: interval.sub.plaus,
          interval_missed_blocks: interval.missedBlocks,
          notehub_event: event.event || null,
        })}
        on conflict (device_id, notehub_event) do nothing`;

      if (interval.meanScore !== null || interval.errorPct !== null) {
        await updateDevice(device.id, {
          quality_score: interval.meanScore,
          quality_error_pct: interval.errorPct,
          quality_updated_at: timestamp,
          last_seen: timestamp,
        });
      }
    });
  }

  // settings.qo carries nfc_short_id, the compact device identity the NFC
  // landing page and record-nfc-tap use to find this device without a login.
  // Stored verbatim: the firmware computes it (crc32 of the Notecard UID).
  if (event.file === 'settings.qo' && body.settings_nfc_short_id !== undefined) {
    await step('device nfc_short_id update', () =>
      updateDevice(device.id, { nfc_short_id: body.settings_nfc_short_id }));
  }

  if (event.file === '_track.qo' && event.where_lat && event.where_lon) {
    await step('device location update', () => updateDevice(device.id, {
      coordinates: coordinates(event.where_lat!, event.where_lon!),
      ...(event.where_location && { location: event.where_location }),
      last_seen: timestamp,
    }));
  }

  // Session events (device connect/disconnect)
  if (event.file === '_session.qo') {
    const connecting = body.why === 'connected' || body.why === 'online';
    await step('device session update', () =>
      updateDevice(device.id, { status: connecting ? 'online' : 'offline', last_seen: timestamp }));
  }

  // Alarms. Current firmware (cloud_sync_raise_alarm) sends a flat
  // { code, message } body; older firmware other shapes (e.g. a nested
  // { flow: { status, value } }), so anything else is stored as a generic dump.
  if (event.file === 'alarm.qo' && event.body) {
    let type = 'alarm';
    let severity = 'medium';
    let message: string;

    if (body.code !== undefined) {
      const known = ALARM_CODES[body.code];
      const title = known ? known.title : `Alarm (code ${body.code})`;
      if (known) severity = known.severity;
      message = body.message ? `${title}: ${body.message}` : title;
    } else if (body.flow) {
      type = 'leak';
      severity = body.flow.status === 'high' ? 'high' : 'medium';
      message = `Flow ${body.flow.status}: ${body.flow.value}`;
    } else {
      const details = Object.entries(body)
        .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
        .join(', ');
      message = details ? `Alarm: ${details}` : 'Device alarm triggered';
    }

    // A parked device is out of service: its alarms are not alerts.
    if (device.parked) {
      console.log(`notehub-webhook: ignored alarm from parked device ${device.name}: ${message}`);
    } else {
      await step('alarm alert', () => sql`
        insert into alerts (device_id, type, message, severity, created_at)
        values (${device.id}, ${type}, ${message}, ${severity}, ${timestamp})`);
    }
    await step('device last_seen update', () => updateDevice(device.id, { last_seen: timestamp }));
  }

  return {
    success: true,
    message: 'Webhook processed successfully',
    device: device.name,
    device_uid: event.device,
    event_type: event.file,
    timestamp: timestamp.toISOString(),
  };
}
