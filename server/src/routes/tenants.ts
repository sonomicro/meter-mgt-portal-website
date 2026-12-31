import { randomBytes } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { assertTenant, badRequest, notFound, pick, tenantScope, uuidParam } from '../access.js';
import { type AppEnv, createLogin, MIN_PASSWORD_LENGTH, requireAdmin, requireUser, setPassword } from '../auth.js';
import { config } from '../config.js';
import { sql } from '../db.js';
import { jsonBody } from '../http.js';
import { notehubConfigured } from '../notehub.js';
import { syncTenant } from '../sync.js';

export const tenantRoutes = new Hono<AppEnv>();
tenantRoutes.use('*', requireUser);

// Every column but password_hash, which never leaves the server.
const tenantFields = () => sql`
  t.id, t.name, t.email, t.company, t.phone, t.address, t.plan, t.status,
  t.created_at, t.last_login, t.notehub_fleet_uid, t.user_id, t.logo_url, t.primary_color`;

// Device count, summed usage and unresolved alerts on unparked devices, as
// the admin tenant list showed them; deleted devices are not counted.
const tenantStats = () => sql`
  (select count(*) from devices d where d.tenant_id = t.id and d.deleted_at is null) as devices_count,
  (select coalesce(sum(d.total_usage), 0) from devices d where d.tenant_id = t.id and d.deleted_at is null) as total_usage,
  (select count(*) from alerts a join devices d on d.id = a.device_id
    where d.tenant_id = t.id and d.deleted_at is null and not d.parked and not coalesce(a.resolved, false)) as active_alerts`;

const ADMIN_FIELDS = ['name', 'email', 'company', 'phone', 'address', 'plan', 'status', 'primary_color', 'notehub_fleet_uid'] as const;
const TENANT_FIELDS = ['name', 'company', 'phone', 'address'] as const;

async function loadTenant(id: string) {
  const [tenant] = await sql`select ${tenantFields()}, ${tenantStats()} from tenants t where t.id = ${id}`;
  if (!tenant) notFound('Tenant');
  return tenant;
}

/** Runs a Notehub fleet sync without failing the request; returns a warning on failure. */
async function trySyncTenant(tenantId: string, operation: 'create' | 'update'): Promise<string | undefined> {
  if (!notehubConfigured()) return undefined;
  try {
    await syncTenant(tenantId, operation);
    return undefined;
  } catch (error) {
    console.warn(`tenants: Notehub fleet ${operation} for ${tenantId} failed:`, error);
    return `Saved, but the Notehub fleet could not be ${operation}d: ${error instanceof Error ? error.message : error}`;
  }
}

// Admin: all tenants with their statistics. Tenant: a list with itself.
tenantRoutes.get('/', async (c) => {
  const own = tenantScope(c.var.session);
  const rows = own
    ? await sql`select ${tenantFields()}, ${tenantStats()} from tenants t where t.id = ${own}`
    : await sql`select ${tenantFields()}, ${tenantStats()} from tenants t order by t.created_at desc`;
  return c.json(rows);
});

tenantRoutes.get('/:id', async (c) => {
  const id = uuidParam(c.req.param('id'));
  assertTenant(c.var.session, id);
  return c.json(await loadTenant(id));
});

// Creates the tenant with its login, then its Notehub fleet.
tenantRoutes.post('/', requireAdmin, async (c) => {
  const body = await jsonBody<Record<string, unknown>>(c);
  const { name, email, company, password } = body;
  if (typeof name !== 'string' || !name.trim()) badRequest('name is required');
  if (typeof email !== 'string' || !email.trim()) badRequest('email is required');
  if (typeof company !== 'string' || !company.trim()) badRequest('company is required');
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    badRequest(`password must be at least ${MIN_PASSWORD_LENGTH} characters long`);
  }

  const id = await sql.begin(async (tx) => {
    const userId = await createLogin(tx, email.trim(), password, { name: name.trim(), role: 'tenant' });
    const fields = {
      ...pick(body, ['phone', 'address', 'plan', 'primary_color']),
      name: name.trim(),
      email: email.trim(),
      company: company.trim(),
      user_id: userId,
      // The login lives in auth.users; this legacy column is NOT NULL.
      password_hash: '',
    };
    const [row] = await tx`insert into tenants ${tx(fields)} returning id`;
    return row.id as string;
  });

  const warning = await trySyncTenant(id, 'create');
  return c.json({ ...(await loadTenant(id)), ...(warning && { warning }) }, 201);
});

// Admin: any field (and the password); tenant: its own contact details.
tenantRoutes.patch('/:id', async (c) => {
  const id = uuidParam(c.req.param('id'));
  const session = c.var.session;
  assertTenant(session, id);
  const body = await jsonBody<Record<string, unknown>>(c);
  const fields = pick(body, session.role === 'admin' ? ADMIN_FIELDS : TENANT_FIELDS);
  const password = session.role === 'admin' ? body.password : undefined;
  if (password !== undefined && (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH)) {
    badRequest(`password must be at least ${MIN_PASSWORD_LENGTH} characters long`);
  }
  if (Object.keys(fields).length === 0 && password === undefined) {
    badRequest('Nothing to update');
  }

  const [before] = await sql`select company, user_id from tenants where id = ${id}`;
  if (!before) notFound('Tenant');

  await sql.begin(async (tx) => {
    if (Object.keys(fields).length > 0) {
      await tx`update tenants set ${tx(fields)} where id = ${id}`;
    }
    // The login's email follows the tenant's.
    if (typeof fields.email === 'string' && before.user_id) {
      await tx`update auth.users set email = ${fields.email}, updated_at = now() where id = ${before.user_id}`;
    }
  });
  if (typeof password === 'string') {
    if (!before.user_id) badRequest('Tenant has no login to set a password on');
    await setPassword(before.user_id, password);
  }

  const warning = fields.company !== undefined && fields.company !== before.company
    ? await trySyncTenant(id, 'update')
    : undefined;
  return c.json({ ...(await loadTenant(id)), ...(warning && { warning }) });
});

// Deleting the login cascades to the tenant (tenants.user_id); its devices
// stay, unassigned (devices.tenant_id is set null).
tenantRoutes.delete('/:id', requireAdmin, async (c) => {
  const id = uuidParam(c.req.param('id'));
  const [tenant] = await sql`select user_id, logo_url from tenants where id = ${id}`;
  if (!tenant) notFound('Tenant');
  await sql.begin(async (tx) => {
    await tx`delete from tenants where id = ${id}`;
    if (tenant.user_id) await tx`delete from auth.users where id = ${tenant.user_id}`;
  });
  await removeLogoFile(tenant.logo_url);
  return c.json({ success: true });
});

// --- Logos -----------------------------------------------------------------
// Stored under UPLOAD_DIR/tenant-logos and served at /uploads/tenant-logos/.
// SVG is refused: served from the portal's own origin it could run script.

const LOGO_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};
const MAX_LOGO_BYTES = 2 * 1024 * 1024;
const LOGO_PREFIX = '/uploads/tenant-logos/';

async function removeLogoFile(logoUrl: string | null | undefined): Promise<void> {
  if (!logoUrl?.startsWith(LOGO_PREFIX)) return; // e.g. an old Supabase Storage URL
  const name = logoUrl.slice(LOGO_PREFIX.length);
  if (!/^[\w.-]+$/.test(name)) return;
  await unlink(join(config.uploadDir, 'tenant-logos', name)).catch(() => {});
}

// multipart/form-data with the image in a field named "file".
tenantRoutes.put('/:id/logo', async (c) => {
  const id = uuidParam(c.req.param('id'));
  assertTenant(c.var.session, id);
  const [tenant] = await sql`select logo_url from tenants where id = ${id}`;
  if (!tenant) notFound('Tenant');

  const length = Number(c.req.header('content-length') ?? 0);
  if (length > MAX_LOGO_BYTES + 64 * 1024) {
    throw new HTTPException(413, { message: 'Logo must be at most 2 MB' });
  }
  const form = await c.req.parseBody().catch(() => badRequest('Expected multipart/form-data'));
  const file = form.file;
  if (!(file instanceof File)) badRequest('Missing file field');
  const extension = LOGO_TYPES[file.type];
  if (!extension) badRequest('Logo must be a PNG, JPEG, WebP or GIF image');
  if (file.size > MAX_LOGO_BYTES) {
    throw new HTTPException(413, { message: 'Logo must be at most 2 MB' });
  }

  const dir = join(config.uploadDir, 'tenant-logos');
  await mkdir(dir, { recursive: true });
  // A new name each time, so browsers and caches never show the old logo.
  const name = `${id}-${randomBytes(6).toString('hex')}.${extension}`;
  await writeFile(join(dir, name), Buffer.from(await file.arrayBuffer()));

  const logoUrl = LOGO_PREFIX + name;
  await sql`update tenants set logo_url = ${logoUrl} where id = ${id}`;
  await removeLogoFile(tenant.logo_url);
  return c.json({ logo_url: logoUrl });
});

tenantRoutes.delete('/:id/logo', async (c) => {
  const id = uuidParam(c.req.param('id'));
  assertTenant(c.var.session, id);
  const [tenant] = await sql`select logo_url from tenants where id = ${id}`;
  if (!tenant) notFound('Tenant');
  await sql`update tenants set logo_url = null where id = ${id}`;
  await removeLogoFile(tenant.logo_url);
  return c.json({ logo_url: null });
});
