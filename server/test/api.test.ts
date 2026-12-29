// Integration tests for the data API: every access rule against a real
// database. They need an empty development database (scripts/dev-db.sh) and
// change its data, so never point them at production:
//
//   TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/meter npm test
//
// Without TEST_DATABASE_URL they are skipped.
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';

const dbUrl = process.env.TEST_DATABASE_URL;

describe('data API', { skip: !dbUrl && 'TEST_DATABASE_URL not set' }, () => {
  let app: typeof import('../src/app.js').app;
  let sql: typeof import('../src/db.js').sql;
  const run = Date.now().toString(36);
  const cookies: Record<string, string> = {};
  const ids: Record<string, string> = {};

  async function call(who: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    // Like a browser on the portal: same-origin Origin header on every request.
    const init: RequestInit = { method, headers: { Origin: 'http://localhost', Host: 'localhost', ...headers } };
    if (who) (init.headers as Record<string, string>).Cookie = cookies[who];
    if (body instanceof FormData) {
      init.body = body;
    } else if (body !== undefined) {
      (init.headers as Record<string, string>)['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await app.request(`http://localhost${path}`, init);
    const text = await res.text();
    let json: any;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, json, res };
  }

  async function login(who: string, email: string, password: string) {
    const res = await app.request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(res.status, 200, `login ${who}: ${await res.clone().text()}`);
    cookies[who] = res.headers.get('set-cookie')!.split(';')[0];
  }

  before(async () => {
    process.env.DATABASE_URL = dbUrl;
    process.env.SESSION_SECRET ??= 'test-secret-test-secret-test-secret-123';
    process.env.UPLOAD_DIR = await mkdtemp(join(tmpdir(), 'mgm-uploads-'));
    process.env.NOTEHUB_WEBHOOK_SECRET = 'test-webhook-secret';
    process.env.WEBSITE_ORIGIN = 'https://www.example.com';
    process.env.GITHUB_CLIENT_ID = 'gh-client';
    process.env.GITHUB_CLIENT_SECRET = 'gh-secret';
    delete process.env.SMTP_HOST;
    for (const key of ['NOTEHUB_PROJECT_UID', 'NOTEHUB_AUTH_TOKEN', 'NOTEHUB_CLIENT_ID', 'NOTEHUB_CLIENT_SECRET']) {
      delete process.env[key];
    }
    ({ app } = await import('../src/app.js'));
    ({ sql } = await import('../src/db.js'));
    const { createAdmin } = await import('../src/admins.js');
    await createAdmin(`admin-${run}@example.com`, 'admin-pass', 'Test Admin');
    await login('admin', `admin-${run}@example.com`, 'admin-pass');
  });

  after(async () => {
    await sql?.end();
  });

  test('requires a session', async () => {
    assert.equal((await call(null, 'GET', '/api/devices')).status, 401);
    assert.equal((await call(null, 'GET', '/api/tenants')).status, 401);
  });

  test('admin creates tenants with a login; no password hash is returned', async () => {
    for (const t of ['a', 'b']) {
      const r = await call('admin', 'POST', '/api/tenants', {
        name: `Tenant ${t}`, email: `tenant-${t}-${run}@example.com`, company: `Company ${t} ${run}`, password: `pass-${t}-123`,
      });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      assert.equal(r.json.password_hash, undefined);
      assert.equal(r.json.devices_count, 0);
      ids[`tenant_${t}`] = r.json.id;
      await login(t, `tenant-${t}-${run}@example.com`, `pass-${t}-123`);
    }
    const dup = await call('admin', 'POST', '/api/tenants', {
      name: 'Dup', email: `tenant-a-${run}@example.com`, company: 'Dup', password: 'whatever1',
    });
    assert.equal(dup.status, 409);
  });

  test('tenants cannot create tenants or admins', async () => {
    assert.equal((await call('a', 'POST', '/api/tenants', { name: 'x', email: 'x@example.com', company: 'x', password: 'xxxxxx' })).status, 403);
    assert.equal((await call('a', 'POST', '/api/admin/admins', { name: 'x', email: 'x@example.com', password: 'xxxxxx' })).status, 403);
  });

  test('a tenant sees and edits only itself, and only its contact details', async () => {
    const list = await call('a', 'GET', '/api/tenants');
    assert.deepEqual(list.json.map((t: any) => t.id), [ids.tenant_a]);
    assert.equal(list.json[0].password_hash, undefined);
    assert.equal((await call('a', 'GET', `/api/tenants/${ids.tenant_b}`)).status, 403);
    assert.equal((await call('a', 'PATCH', `/api/tenants/${ids.tenant_b}`, { name: 'hijack' })).status, 403);
    assert.equal((await call('a', 'PATCH', `/api/tenants/${ids.tenant_a}`, { plan: 'enterprise' })).status, 400);
    const ok = await call('a', 'PATCH', `/api/tenants/${ids.tenant_a}`, { phone: '555', plan: 'enterprise', status: 'inactive' });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.phone, '555');
    assert.equal(ok.json.plan, 'basic');
    assert.equal(ok.json.status, 'active');
  });

  test('a deactivated tenant cannot log in or keep using its session', async () => {
    await call('admin', 'PATCH', `/api/tenants/${ids.tenant_b}`, { status: 'inactive' });
    const r = await app.request('http://localhost/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: `tenant-b-${run}@example.com`, password: 'pass-b-123' }),
    });
    assert.equal(r.status, 401);
    assert.equal((await call('b', 'GET', '/api/auth/me')).status, 401);
    await call('admin', 'PATCH', `/api/tenants/${ids.tenant_b}`, { status: 'active' });
  });

  test('admin password change on a tenant works', async () => {
    assert.equal((await call('admin', 'PATCH', `/api/tenants/${ids.tenant_b}`, { password: 'new-pass-b' })).status, 200);
    await login('b', `tenant-b-${run}@example.com`, 'new-pass-b');
  });

  test('devices: create, scoping and field rules', async () => {
    const a = await call('admin', 'POST', '/api/devices', {
      device_id: `dev-a-${run}`, serial_number: `sn-a-${run}`, name: 'Device A', tenant_id: ids.tenant_a,
      notehub_device_uid: `dev:a${run}`,
    });
    assert.equal(a.status, 201, JSON.stringify(a.json));
    ids.dev_a = a.json.id;
    const b = await call('b', 'POST', '/api/devices', {
      device_id: `dev-b-${run}`, serial_number: `sn-b-${run}`, name: 'Device B', tenant_id: ids.tenant_a,
    });
    assert.equal(b.status, 201, JSON.stringify(b.json));
    assert.equal(b.json.tenant_id, ids.tenant_b, 'a tenant always creates devices for itself');
    ids.dev_b = b.json.id;

    const clash = await call('b', 'PATCH', `/api/devices/${ids.dev_b}`, { notehub_device_uid: `dev:a${run}` });
    assert.equal(clash.status, 400, 'cannot take over another device\'s Notehub UID');

    const mine = await call('a', 'GET', `/api/devices?tenant_id=${ids.tenant_b}`);
    assert.deepEqual(mine.json.map((d: any) => d.id), [ids.dev_a]);
    assert.equal((await call('a', 'GET', `/api/devices/${ids.dev_b}`)).status, 403);
    assert.equal((await call('a', 'PATCH', `/api/devices/${ids.dev_b}`, { alias: 'x' })).status, 403);
    assert.equal((await call('a', 'DELETE', `/api/devices/${ids.dev_b}`)).status, 403);

    const edit = await call('a', 'PATCH', `/api/devices/${ids.dev_a}`, { alias: 'Kitchen', tenant_id: ids.tenant_b, status: 'maintenance' });
    assert.equal(edit.status, 200);
    assert.equal(edit.json.alias, 'Kitchen');
    assert.equal(edit.json.tenant_id, ids.tenant_a, 'tenant_id is not a tenant-editable field');
    assert.equal(typeof edit.json.total_usage, 'number');

    assert.equal((await call('admin', 'GET', '/api/devices')).json.length >= 2, true);
    assert.equal((await call('admin', 'GET', '/api/devices/not-a-uuid')).status, 400);
  });

  test('webhook stores flow readings, including negative rates', async () => {
    const event = (uid: string, rate: number, volume: number) => ({
      event: `ev-${uid}-${rate}-${run}`, device: `dev:a${run}`, file: 'data.qo', when: Math.floor(Date.now() / 1000) - 60,
      body: { flow_sensor_1_volume_flow_rate: rate, flow_sensor_1_totalizer: volume, flow_sensor_1_period_s: 3600 },
    });
    const send = (body: unknown, secret = 'test-webhook-secret') => app.request('http://localhost/api/webhooks/notehub', {
      method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal((await send(event('x', 1, 1), 'wrong')).status, 401);
    const before = (await call('admin', 'GET', `/api/devices/${ids.dev_a}`)).json.total_usage;
    assert.equal((await send(event('neg', -30.4, 0.5))).status, 200);
    assert.equal((await send(event('neg', -30.4, 0.5))).status, 200, 'a repeated event is accepted and ignored');
    const device = (await call('admin', 'GET', `/api/devices/${ids.dev_a}`)).json;
    assert.equal(device.flow_rate, -30.4);
    assert.ok(device.total_usage > before, 'the volume is counted once');
    const [{ n }] = await sql`select count(*)::int as n from device_data where device_id = ${ids.dev_a} and flow_rate < 0`;
    assert.equal(n, 1);
  });

  test('fleet groups belong to one tenant', async () => {
    const g = await call('b', 'POST', '/api/fleet-groups', { name: 'Floor 1', tenant_id: ids.tenant_a });
    assert.equal(g.status, 201);
    assert.equal(g.json.tenant_id, ids.tenant_b);
    ids.group_b = g.json.id;
    assert.equal((await call('a', 'PATCH', `/api/fleet-groups/${ids.group_b}`, { name: 'x' })).status, 403);
    assert.equal((await call('a', 'DELETE', `/api/fleet-groups/${ids.group_b}`)).status, 403);
    assert.equal((await call('a', 'GET', '/api/fleet-groups')).json.length, 0);
    const cross = await call('a', 'PATCH', `/api/devices/${ids.dev_a}`, { fleet_group_id: ids.group_b });
    assert.equal(cross.status, 400, 'cannot put a device in another tenant\'s group');
    assert.equal((await call('b', 'PATCH', `/api/devices/${ids.dev_b}`, { fleet_group_id: ids.group_b })).status, 200);
    const dup = await call('b', 'POST', '/api/fleet-groups', { name: 'Floor 1' });
    assert.equal(dup.status, 409);
  });

  test('readings, env and quality are scoped to the tenant\'s devices', async () => {
    await sql`insert into device_data (device_id, timestamp, flow_rate, total_volume)
              values (${ids.dev_a}, now() - interval '1 hour', 1.5, 90), (${ids.dev_b}, now() - interval '1 hour', 2, 120)`;
    await sql`insert into device_env_data (device_id, timestamp, temperature_c) values (${ids.dev_b}, now(), 21.5)`;
    const from = new Date(Date.now() - 86_400_000).toISOString();
    const a = await call('a', 'GET', `/api/readings?from=${from}`);
    assert.equal(a.status, 200);
    assert.ok(a.json.length > 0);
    assert.ok(a.json.every((r: any) => r.device_id === ids.dev_a), 'only the tenant\'s own device');
    assert.ok(a.json.some((r: any) => r.flow_rate === 1.5), 'numeric values arrive as numbers');
    assert.equal((await call('a', 'GET', `/api/readings?from=${from}&device_id=${ids.dev_b}`)).status, 403);
    const asked = await call('a', 'GET', `/api/readings?from=${from}&tenant_id=${ids.tenant_b}`);
    assert.ok(asked.json.every((r: any) => r.device_id === ids.dev_a), 'tenant_id is ignored for tenants');
    assert.equal((await call('a', 'GET', `/api/devices/${ids.dev_b}/env?from=${from}`)).status, 403);
    const env = await call('b', 'GET', `/api/devices/${ids.dev_b}/env?from=${from}`);
    assert.equal(env.json[0].temperature_c, 21.5);
    assert.equal((await call('a', 'GET', '/api/readings')).status, 400, 'from is required');
  });

  test('alerts are scoped, resolvable and deletable by their tenant', async () => {
    const [alertA] = await sql`insert into alerts (device_id, type, message, severity) values (${ids.dev_a}, 'leak', 'a', 'high') returning id`;
    const [alertB] = await sql`insert into alerts (device_id, type, message, severity) values (${ids.dev_b}, 'leak', 'b', 'high') returning id`;
    const list = await call('a', 'GET', '/api/alerts');
    assert.deepEqual(list.json.map((x: any) => x.id), [alertA.id]);
    assert.equal(list.json[0].devices.id, ids.dev_a);
    assert.equal((await call('a', 'POST', `/api/alerts/${alertB.id}/resolve`)).status, 403);
    assert.equal((await call('a', 'DELETE', `/api/alerts/${alertB.id}`)).status, 403);
    const resolved = await call('a', 'POST', `/api/alerts/${alertA.id}/resolve`);
    assert.equal(resolved.json.resolved, true);
    assert.equal((await call('b', 'DELETE', `/api/alerts/${alertB.id}`)).status, 200);
    assert.equal((await call('admin', 'GET', `/api/alerts?tenant_id=${ids.tenant_a}`)).json.length, 1);
  });

  test('a tenant deleting a device only marks it deleted; admins restore or delete permanently', async () => {
    const created = await call('a', 'POST', '/api/devices', {
      device_id: `dev-c-${run}`, serial_number: `sn-c-${run}`, name: 'Device C', notehub_device_uid: `dev:c${run}`,
    });
    const id = created.json.id;
    assert.equal((await call('a', 'DELETE', `/api/devices/${id}?permanent=true`)).status, 403, 'tenants cannot delete permanently');

    const del = await call('a', 'DELETE', `/api/devices/${id}`);
    assert.deepEqual(del.json, { success: true, permanent: false });
    assert.ok(!(await call('a', 'GET', '/api/devices')).json.some((d: any) => d.id === id), 'hidden from the tenant');
    assert.equal((await call('a', 'GET', `/api/devices/${id}`)).status, 404);
    assert.equal((await call('a', 'PATCH', `/api/devices/${id}`, { alias: 'x' })).status, 404);
    assert.equal((await call('a', 'POST', `/api/notehub/devices/${id}/commands`, { command_type: 'env_variable', payload: {} })).status, 503,
      'Notehub is not configured in tests; with it configured, a deleted device is refused (403)');

    // Still in the database and still receiving readings, but no alerts.
    const [row] = await sql`select deleted_at, deleted_by, notehub_device_uid from devices where id = ${id}`;
    assert.ok(row.deleted_at);
    assert.ok(row.deleted_by);
    const alarm = await app.request('http://localhost/api/webhooks/notehub', {
      method: 'POST', headers: { Authorization: 'Bearer test-webhook-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: `alarm-${run}`, device: row.notehub_device_uid, file: 'alarm.qo', when: Math.floor(Date.now() / 1000), body: { code: 100 } }),
    });
    assert.equal(alarm.status, 200);
    assert.equal((await sql`select 1 from alerts where device_id = ${id}`).length, 0, 'a deleted device raises no alerts');

    const deleted = await call('admin', 'GET', '/api/devices?deleted=only');
    assert.ok(deleted.json.some((d: any) => d.id === id && d.deleted_at));
    assert.ok(!(await call('admin', 'GET', '/api/devices')).json.some((d: any) => d.id === id));
    assert.equal((await call('a', 'GET', '/api/devices?deleted=only')).json.length, (await call('a', 'GET', '/api/devices')).json.length,
      'tenants cannot list deleted devices');

    assert.equal((await call('a', 'POST', `/api/devices/${id}/restore`)).status, 403);
    const restored = await call('admin', 'POST', `/api/devices/${id}/restore`);
    assert.equal(restored.json.deleted_at, null);
    assert.ok((await call('a', 'GET', '/api/devices')).json.some((d: any) => d.id === id));

    const gone = await call('admin', 'DELETE', `/api/devices/${id}?permanent=true`);
    assert.deepEqual(gone.json, { success: true, permanent: true });
    assert.equal((await sql`select 1 from devices where id = ${id}`).length, 0);
  });

  test('leak settings: tenant defaults, device overrides, scoping', async () => {
    const global = await call('a', 'PUT', '/api/leak-settings', { device_id: null, tenant_id: ids.tenant_b, flow_duration_threshold: 9 });
    assert.equal(global.status, 200);
    assert.equal(global.json.tenant_id, ids.tenant_a);
    const again = await call('a', 'PUT', '/api/leak-settings', { device_id: null, enabled: false });
    assert.equal(again.json.id, global.json.id, 'updates the same row');
    const device = await call('a', 'PUT', '/api/leak-settings', { device_id: ids.dev_a, min_flow_rate_threshold: 2.5 });
    assert.equal(device.json.flow_duration_threshold, 9, 'a new device row starts from the tenant defaults');
    assert.equal(device.json.enabled, false);
    assert.equal(device.json.min_flow_rate_threshold, 2.5);
    assert.equal((await call('a', 'GET', '/api/leak-settings')).json.length, 2);
    assert.equal((await call('a', 'PUT', '/api/leak-settings', { device_id: ids.dev_b, enabled: true })).status, 403);
    assert.equal((await call('a', 'GET', `/api/leak-settings?device_id=${ids.dev_b}`)).status, 403);
    assert.equal((await call('admin', 'GET', `/api/leak-settings?tenant_id=${ids.tenant_a}`)).json.length, 2);
  });

  test('usage statistics are for admins', async () => {
    const from = new Date(Date.now() - 86_400_000).toISOString();
    assert.equal((await call('a', 'GET', `/api/usage/devices?from=${from}`)).status, 403);
    for (const kind of ['devices', 'webhooks', 'proxy']) {
      const r = await call('admin', 'GET', `/api/usage/${kind}?from=${from}`);
      assert.equal(r.status, 200);
      assert.ok(Array.isArray(r.json));
    }
  });

  test('logos: upload, serve, replace, refuse SVG and other tenants', async () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4b00000000049454e44ae426082', 'hex');
    const form = () => {
      const f = new FormData();
      f.append('file', new File([png], 'logo.png', { type: 'image/png' }));
      return f;
    };
    const origin = { Origin: 'http://localhost', Host: 'localhost' };
    const up = await call('a', 'PUT', `/api/tenants/${ids.tenant_a}/logo`, form(), origin);
    assert.equal(up.status, 200, JSON.stringify(up.json));
    assert.match(up.json.logo_url, /^\/uploads\/tenant-logos\/.+\.png$/);
    const served = await app.request(`http://localhost${up.json.logo_url}`);
    assert.equal(served.status, 200);
    assert.equal(served.headers.get('content-type'), 'image/png');

    const svg = new FormData();
    svg.append('file', new File(['<svg/>'], 'x.svg', { type: 'image/svg+xml' }));
    assert.equal((await call('a', 'PUT', `/api/tenants/${ids.tenant_a}/logo`, svg, origin)).status, 400);
    assert.equal((await call('a', 'PUT', `/api/tenants/${ids.tenant_b}/logo`, form(), origin)).status, 403);

    const crossSite = await call('a', 'PUT', `/api/tenants/${ids.tenant_a}/logo`, form(), { Origin: 'https://evil.example', Host: 'localhost' });
    assert.equal(crossSite.status, 403, 'cross-site form posts are refused');

    const second = await call('a', 'PUT', `/api/tenants/${ids.tenant_a}/logo`, form(), origin);
    assert.notEqual(second.json.logo_url, up.json.logo_url);
    assert.equal((await app.request(`http://localhost${up.json.logo_url}`)).status, 404, 'the old file is removed');
    const removed = await call('a', 'DELETE', `/api/tenants/${ids.tenant_a}/logo`);
    assert.equal(removed.json.logo_url, null);
  });

  test('admin assigns devices; the tenant then sees them', async () => {
    const r = await call('admin', 'POST', '/api/devices/assign', { device_ids: [ids.dev_b], tenant_id: ids.tenant_a });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.results, [{ deviceId: ids.dev_b, success: true }]);
    assert.equal((await call('a', 'GET', '/api/devices')).json.length, 2);
    assert.equal((await call('a', 'POST', '/api/devices/assign', { device_ids: [ids.dev_b], tenant_id: null })).status, 403);
    const back = await call('admin', 'POST', '/api/devices/assign', { device_ids: [ids.dev_b], tenant_id: ids.tenant_b });
    assert.equal(back.json.results[0].success, true);
  });

  test('moving a device to another tenant drops the old tenant\'s group and leak settings', async () => {
    const settingsOf = async (id: string) =>
      (await sql`select tenant_id from leak_detection_settings where device_id = ${id}`).map((r) => r.tenant_id);
    const groupOf = async (id: string) => (await sql`select fleet_group_id from devices where id = ${id}`)[0].fleet_group_id;

    // Tenant b puts its device in its group and gives it its own leak settings.
    assert.equal((await call('b', 'PATCH', `/api/devices/${ids.dev_b}`, { fleet_group_id: ids.group_b })).status, 200);
    assert.equal((await call('b', 'PUT', '/api/leak-settings', { device_id: ids.dev_b, min_flow_rate_threshold: 3 })).status, 200);

    // Re-assigning to the same tenant changes nothing.
    await call('admin', 'POST', '/api/devices/assign', { device_ids: [ids.dev_b], tenant_id: ids.tenant_b });
    assert.equal(await groupOf(ids.dev_b), ids.group_b);
    assert.deepEqual(await settingsOf(ids.dev_b), [ids.tenant_b]);

    // Assigning to tenant a removes both, and tenant a can use the device.
    await call('admin', 'POST', '/api/devices/assign', { device_ids: [ids.dev_b], tenant_id: ids.tenant_a });
    assert.equal(await groupOf(ids.dev_b), null);
    assert.deepEqual(await settingsOf(ids.dev_b), []);
    assert.equal((await call('a', 'PUT', '/api/leak-settings', { device_id: ids.dev_b, enabled: false })).status, 200);

    // An admin edit that changes the tenant does the same.
    await sql`update devices set fleet_group_id = null where id = ${ids.dev_b}`;
    assert.equal((await call('admin', 'PATCH', `/api/devices/${ids.dev_b}`, { tenant_id: ids.tenant_b, fleet_group_id: ids.group_b })).status, 200);
    assert.equal(await groupOf(ids.dev_b), ids.group_b, 'a group of the new tenant is kept');
    assert.deepEqual(await settingsOf(ids.dev_b), []);
    assert.equal((await call('b', 'GET', '/api/devices')).json.some((d: any) => d.id === ids.dev_b), true);
  });

  test('website contact form: only from the website, honeypot, errors', async () => {
    const post = (origin: string | null, fields: Record<string, string>) => app.request('http://localhost/api/website/contact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(origin && { Origin: origin }) },
      body: new URLSearchParams(fields).toString(),
    });
    const valid = { name: 'A', email: 'a@example.org', message: 'Hi', language: 'en' };
    assert.equal((await post(null, valid)).status, 403);
    assert.equal((await post('https://evil.example', valid)).status, 403);
    const bot = await post('https://www.example.com', { ...valid, 'bot-field': 'spam' });
    assert.equal(bot.status, 303);
    assert.equal(bot.headers.get('location'), '/en/thanks/');
    const badEmail = await post('https://www.example.com', { ...valid, email: 'nope', language: 'is' });
    assert.equal(badEmail.headers.get('location'), '/contact/?error=1');
    // No SMTP server configured in tests: the form reports the failure.
    const noMail = await post('https://www.example.com', valid);
    assert.equal(noMail.headers.get('location'), '/en/contact/?error=1');
  });

  test('website CMS sign-in: GitHub redirect, state check, popup headers', async () => {
    const start = await app.request('http://localhost/api/website/cms/auth?provider=github&scope=repo');
    assert.equal(start.status, 302);
    const location = new URL(start.headers.get('location')!);
    assert.equal(location.origin + location.pathname, 'https://github.com/login/oauth/authorize');
    assert.equal(location.searchParams.get('client_id'), 'gh-client');
    assert.equal(location.searchParams.get('redirect_uri'), 'https://www.example.com/api/cms/callback');
    const state = location.searchParams.get('state')!;
    assert.match(start.headers.get('set-cookie')!, new RegExp(`cms_oauth_state=${state};.*Path=/api/cms`));

    // A callback that this browser did not start is refused, without asking GitHub.
    const forged = await app.request(`http://localhost/api/website/cms/callback?code=x&state=${state}`);
    assert.equal(forged.status, 200);
    assert.equal(forged.headers.get('cross-origin-opener-policy'), 'unsafe-none');
    const html = await forged.text();
    assert.match(html, /authorization:github:error:/);
    assert.match(html, /"https:\/\/www.example.com"/, 'messages only go to the website');

    // The rest of the API keeps its stricter headers and session checks.
    const other = await app.request('http://localhost/api/health');
    assert.equal(other.headers.get('cross-origin-opener-policy'), 'same-origin');
  });

  test('admins can add admins', async () => {
    const r = await call('admin', 'POST', '/api/admin/admins', { email: `admin2-${run}@example.com`, password: 'second-admin', name: 'Second' });
    assert.equal(r.status, 201);
    assert.equal(r.json.password_hash, undefined);
    await login('admin2', `admin2-${run}@example.com`, 'second-admin');
  });

  test('deleting a tenant removes its login and keeps its devices unassigned', async () => {
    const [{ user_id }] = await sql`select user_id from tenants where id = ${ids.tenant_b}`;
    assert.equal((await call('admin', 'DELETE', `/api/tenants/${ids.tenant_b}`)).status, 200);
    assert.equal((await sql`select 1 from auth.users where id = ${user_id}`).length, 0);
    const [device] = await sql`select tenant_id, fleet_group_id from devices where id = ${ids.dev_b}`;
    assert.equal(device.tenant_id, null);
    assert.equal(device.fleet_group_id, null);
    assert.equal((await call('b', 'GET', '/api/auth/me')).status, 401);
  });
});
