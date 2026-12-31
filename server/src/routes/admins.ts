import { Hono } from 'hono';
import { createAdmin } from '../admins.js';
import { type AppEnv, requireAdmin } from '../auth.js';
import { sql } from '../db.js';
import { jsonBody } from '../http.js';

// Admin accounts. There is no public sign-up: the first admin is made on the
// server (npm run create-admin), further ones by an admin here.
export const adminAccountRoutes = new Hono<AppEnv>();
adminAccountRoutes.use('*', requireAdmin);

adminAccountRoutes.get('/', async (c) =>
  c.json(await sql`select id, email, name, created_at, last_login from admins order by created_at`));

adminAccountRoutes.post('/', async (c) => {
  const { email, password, name } = await jsonBody<Record<string, unknown>>(c);
  if (typeof email !== 'string' || typeof password !== 'string' || typeof name !== 'string') {
    return c.json({ error: 'email, password and name are required' }, 400);
  }
  return c.json(await createAdmin(email, password, name), 201);
});
