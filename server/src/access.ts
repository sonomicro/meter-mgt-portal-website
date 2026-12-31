import { HTTPException } from 'hono/http-exception';
import type { Session } from './auth.js';
import { sql } from './db.js';

// Access rules for the data API. The Supabase frontend relied on row level
// security, and in places on the service-role key in the browser; here every
// route scopes what it reads and writes to the session:
//   admin  - everything
//   tenant - its own tenant row, its devices and everything hanging off them

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function badRequest(message: string): never {
  throw new HTTPException(400, { message });
}

export function forbidden(message = 'No access'): never {
  throw new HTTPException(403, { message });
}

export function notFound(what: string): never {
  throw new HTTPException(404, { message: `${what} not found` });
}

/** A UUID from a path or query parameter, or 400. */
export function uuidParam(value: string | undefined, name = 'id'): string {
  if (!value || !UUID.test(value)) badRequest(`${name} must be a UUID`);
  return value;
}

/** An optional UUID query parameter: undefined when absent, 400 when malformed. */
export function optionalUuid(value: string | undefined, name: string): string | undefined {
  return value === undefined || value === '' ? undefined : uuidParam(value, name);
}

/**
 * The tenant a request is about. A tenant always gets its own id, whatever it
 * asked for; an admin gets the requested tenant, or undefined for "all".
 */
export function tenantScope(session: Session, requested?: string): string | undefined {
  return session.role === 'tenant' ? session.rid : requested;
}

/** Throws 403 unless the session is an admin or the given tenant. */
export function assertTenant(session: Session, tenantId: string | null | undefined): void {
  if (session.role !== 'admin' && session.rid !== tenantId) forbidden();
}

/**
 * Loads a device's tenant: 404 if it does not exist (or, for a tenant, was
 * deleted), 403 if the session may not see it.
 */
export async function deviceTenant(session: Session, deviceId: string): Promise<string | null> {
  const [device] = await sql`select tenant_id, deleted_at from devices where id = ${deviceId}`;
  if (!device || (session.role === 'tenant' && device.deleted_at)) notFound('Device');
  assertTenant(session, device.tenant_id);
  return device.tenant_id;
}

/** The fields of `body` named in `allowed`; undefined values are dropped. */
export function pick(body: Record<string, unknown>, allowed: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of allowed) {
    if (body[key] !== undefined) out[key] = body[key];
  }
  return out;
}

/** An ISO timestamp query parameter as a Date, or `fallback` when absent. */
export function dateParam(value: string | undefined, name: string, fallback?: Date): Date {
  if (value === undefined || value === '') {
    if (fallback) return fallback;
    badRequest(`${name} is required`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) badRequest(`${name} must be an ISO date`);
  return date;
}

/** Postgres errors a client caused, mapped to HTTP statuses. */
export function postgresStatus(error: unknown): { status: 400 | 409; message: string } | null {
  const code = (error as { code?: string })?.code;
  const detail = (error as { detail?: string; message?: string });
  switch (code) {
    case '22P02': // invalid text representation (bad uuid, number)
    case '22007': // invalid datetime
    case '22003': // numeric out of range
    case '23502': // not null violation
    case '23514': // check violation
      return { status: 400, message: detail.message ?? 'Invalid value' };
    case '23505': // unique violation
      return { status: 409, message: detail.detail ?? 'Already exists' };
    case '23503': // foreign key violation
      return { status: 409, message: detail.detail ?? 'Refers to a missing or in-use record' };
    default:
      return null;
  }
}
