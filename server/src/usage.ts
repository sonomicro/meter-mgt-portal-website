import { sql } from './db.js';

// Daily usage counters shown on the admin data usage page. One row per day
// (UTC) per device / webhook / proxy, as the Supabase functions kept them.

function today(): { start: Date; end: Date } {
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + 1);
  return { start, end };
}

export async function trackDeviceUsage(notehubDeviceUid: string, tenantId: string | null, bytes: number): Promise<void> {
  const { start, end } = today();
  const updated = await sql`
    update device_data_usage
    set bytes_received = bytes_received + ${bytes}, event_count = event_count + 1
    where device_id = ${notehubDeviceUid} and period_start >= ${start} and period_end <= ${end}
    returning id`;
  if (updated.length === 0) {
    await sql`
      insert into device_data_usage (device_id, tenant_id, bytes_received, event_count, period_start, period_end)
      values (${notehubDeviceUid}, ${tenantId}, ${bytes}, 1, ${start}, ${end})`;
  }
}

export async function trackWebhookUsage(name: string, bytes: number): Promise<void> {
  const { start, end } = today();
  const updated = await sql`
    update webhook_usage
    set invocation_count = invocation_count + 1, bytes_processed = bytes_processed + ${bytes}
    where webhook_name = ${name} and period_start >= ${start} and period_end <= ${end}
    returning id`;
  if (updated.length === 0) {
    await sql`
      insert into webhook_usage (webhook_name, invocation_count, bytes_processed, period_start, period_end)
      values (${name}, 1, ${bytes}, ${start}, ${end})`;
  }
}

export async function trackProxyUsage(name: string, bytesSent: number, bytesReceived: number): Promise<void> {
  const { start, end } = today();
  const updated = await sql`
    update proxy_usage
    set request_count = request_count + 1,
        bytes_sent = bytes_sent + ${bytesSent},
        bytes_received = bytes_received + ${bytesReceived}
    where proxy_name = ${name} and period_start >= ${start} and period_end <= ${end}
    returning id`;
  if (updated.length === 0) {
    await sql`
      insert into proxy_usage (proxy_name, request_count, bytes_sent, bytes_received, period_start, period_end)
      values (${name}, 1, ${bytesSent}, ${bytesReceived}, ${start}, ${end})`;
  }
}
