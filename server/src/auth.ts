import bcrypt from 'bcryptjs';
import type postgres from 'postgres';
import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { sign, verify } from 'hono/jwt';
import { config } from './config.js';
import { sql } from './db.js';

export type Role = 'admin' | 'tenant';

export interface Session {
  /** auth.users.id */
  sub: string;
  role: Role;
  /** admins.id or tenants.id */
  rid: string;
  exp: number;
}

export type AppEnv = { Variables: { session: Session } };

const COOKIE = 'mgm_session';

export async function startSession(c: Context, session: Omit<Session, 'exp'>): Promise<void> {
  const maxAge = config.sessionHours * 3600;
  const token = await sign(
    { ...session, exp: Math.floor(Date.now() / 1000) + maxAge },
    config.sessionSecret,
    'HS256',
  );
  setCookie(c, COOKIE, token, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: 'Lax',
    path: '/',
    maxAge,
  });
}

export function endSession(c: Context): void {
  deleteCookie(c, COOKIE, { path: '/', secure: config.cookieSecure });
}

async function readSession(c: Context): Promise<Session | null> {
  const token = getCookie(c, COOKIE);
  if (!token) return null;
  try {
    return (await verify(token, config.sessionSecret, 'HS256')) as unknown as Session;
  } catch {
    return null;
  }
}

export const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  const session = await readSession(c);
  if (!session) {
    throw new HTTPException(401, { message: 'Not signed in' });
  }
  c.set('session', session);
  await next();
};

export const requireAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  const session = await readSession(c);
  if (!session) {
    throw new HTTPException(401, { message: 'Not signed in' });
  }
  if (session.role !== 'admin') {
    throw new HTTPException(403, { message: 'Admins only' });
  }
  c.set('session', session);
  await next();
};

/** Throws 403 unless the session may act on the device (admin, or the device's tenant). */
export async function assertDeviceAccess(session: Session, deviceId: string): Promise<void> {
  if (session.role === 'admin') return;
  const [device] = await sql`select tenant_id, deleted_at from devices where id = ${deviceId}`;
  if (!device || device.deleted_at || device.tenant_id !== session.rid) {
    throw new HTTPException(403, { message: 'No access to this device' });
  }
}

export function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}

// Compared against when the email is unknown, so a wrong email takes as long
// as a wrong password and does not reveal which accounts exist.
const DUMMY_HASH = bcrypt.hashSync('timing-equalizer', 10);

// Only bcrypt hashes are valid ($2a$ from Supabase Auth and pgcrypto, $2b$
// from here). Very old seed rows hold unsalted SHA-256, which the Supabase
// login never accepted either.
async function checkPassword(password: string, hash: string | null | undefined): Promise<boolean> {
  if (!hash || !/^\$2[aby]\$/.test(hash)) {
    await bcrypt.compare(password, DUMMY_HASH);
    return false;
  }
  return bcrypt.compare(password, hash);
}

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  company?: string;
  createdAt: string;
  lastLogin?: string;
}

function toPublicUser(role: Role, row: any): PublicUser {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role,
    ...(role === 'tenant' && { company: row.company }),
    createdAt: row.created_at,
    lastLogin: row.last_login ?? undefined,
  };
}

async function findRoleRecord(userId: string, role?: Role): Promise<{ role: Role; row: any } | null> {
  if (role !== 'tenant') {
    const [admin] = await sql`select * from admins where user_id = ${userId}`;
    if (admin) return { role: 'admin', row: admin };
  }
  if (role !== 'admin') {
    const [tenant] = await sql`select * from tenants where user_id = ${userId}`;
    if (tenant) return { role: 'tenant', row: tenant };
  }
  return null;
}

/**
 * Accounts from before Supabase Auth have only admins/tenants.password_hash
 * (pgcrypto bcrypt). On their first login, create the auth.users entry with
 * the same hash and link it, as the legacy-auth-migrate function did.
 */
async function migrateLegacyAccount(email: string, password: string, role?: Role): Promise<string | null> {
  const tables = role ? [role] : (['admin', 'tenant'] as const);
  for (const table of tables) {
    const rows = table === 'admin'
      ? await sql`select id, name, password_hash from admins where lower(email) = lower(${email}) and user_id is null`
      : await sql`select id, name, password_hash from tenants where lower(email) = lower(${email}) and user_id is null`;
    const legacy = rows[0];
    if (!legacy || !(await checkPassword(password, legacy.password_hash))) continue;

    return sql.begin(async (tx) => {
      const [user] = await tx`
        insert into auth.users (instance_id, aud, role, email, encrypted_password, email_confirmed_at,
                                raw_app_meta_data, raw_user_meta_data)
        values ('00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', ${email},
                ${legacy.password_hash}, now(),
                ${sql.json({ provider: 'email', providers: ['email'] })},
                ${sql.json({ name: legacy.name, role: table })})
        returning id`;
      if (table === 'admin') {
        await tx`update admins set user_id = ${user.id} where id = ${legacy.id}`;
      } else {
        await tx`update tenants set user_id = ${user.id} where id = ${legacy.id}`;
      }
      return user.id as string;
    }) as Promise<string>;
  }
  return null;
}

export class LoginError extends Error {}

export async function login(email: string, password: string, role?: Role): Promise<{ session: Omit<Session, 'exp'>; user: PublicUser }> {
  const [authUser] = await sql`select id, encrypted_password from auth.users where lower(email) = lower(${email})`;

  let userId: string | null = null;
  if (authUser) {
    if (await checkPassword(password, authUser.encrypted_password)) {
      userId = authUser.id;
    }
  } else {
    userId = await migrateLegacyAccount(email, password, role);
  }
  if (!userId) {
    throw new LoginError('Invalid email or password');
  }

  const record = await findRoleRecord(userId, role);
  if (!record) {
    throw new LoginError(role ? `${role === 'admin' ? 'Admin' : 'Tenant'} account not found or access denied` : 'Account not found');
  }
  if (record.role === 'tenant' && record.row.status === 'inactive') {
    throw new LoginError('This account has been deactivated');
  }

  await sql`update auth.users set last_sign_in_at = now() where id = ${userId}`;
  if (record.role === 'admin') {
    await sql`update admins set last_login = now() where id = ${record.row.id}`;
  } else {
    await sql`update tenants set last_login = now() where id = ${record.row.id}`;
  }

  return {
    session: { sub: userId, role: record.role, rid: record.row.id },
    user: toPublicUser(record.role, record.row),
  };
}

/** The signed-in user, or null if the account is gone or (for a tenant) deactivated. */
export async function currentUser(session: Session): Promise<PublicUser | null> {
  const record = await findRoleRecord(session.sub, session.role);
  if (!record || (record.role === 'tenant' && record.row.status === 'inactive')) return null;
  return toPublicUser(record.role, record.row);
}

type Tx = postgres.TransactionSql<any>;

/**
 * Creates the login (auth.users row) for a new admin or tenant and returns its
 * id. Run inside the transaction that creates the admins/tenants row.
 */
export async function createLogin(tx: Tx, email: string, password: string, meta: { name: string; role: Role }): Promise<string> {
  const [taken] = await tx`select 1 from auth.users where lower(email) = lower(${email})`;
  if (taken) {
    throw new HTTPException(409, { message: 'An account with this email already exists' });
  }
  const [user] = await tx`
    insert into auth.users (instance_id, aud, role, email, encrypted_password, email_confirmed_at,
                            raw_app_meta_data, raw_user_meta_data)
    values ('00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', ${email},
            ${await hashPassword(password)}, now(),
            ${tx.json({ provider: 'email', providers: ['email'] })}, ${tx.json(meta)})
    returning id`;
  return user.id as string;
}

/** Changes a user's password. Returns false if currentPassword is given and wrong. */
export async function setPassword(userId: string, newPassword: string, currentPassword?: string): Promise<boolean> {
  if (currentPassword !== undefined) {
    const [user] = await sql`select encrypted_password from auth.users where id = ${userId}`;
    if (!(await checkPassword(currentPassword, user?.encrypted_password))) return false;
  }
  const hash = await hashPassword(newPassword);
  await sql`update auth.users set encrypted_password = ${hash}, updated_at = now() where id = ${userId}`;
  return true;
}

export const MIN_PASSWORD_LENGTH = 6;
