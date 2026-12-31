// Creates an admin account from the command line, for the first admin or
// when nobody can log in:
//
//   npm run create-admin -- <email> "<name>"                      (development)
//   docker compose run --rm api node dist/cli/create-admin.js <email> "<name>"
//
// The password is read from ADMIN_PASSWORD, or generated and printed once.
import { randomBytes } from 'node:crypto';
import { HTTPException } from 'hono/http-exception';
import { createAdmin } from '../admins.js';
import { sql } from '../db.js';

const [email, name] = process.argv.slice(2);
if (!email || !name) {
  console.error('usage: create-admin <email> "<name>"   (password from ADMIN_PASSWORD, or generated)');
  process.exit(2);
}
const password = process.env.ADMIN_PASSWORD || randomBytes(12).toString('base64url');

try {
  const admin = await createAdmin(email, password, name);
  console.log(`Admin created: ${admin.email} (${admin.id})`);
  if (!process.env.ADMIN_PASSWORD) {
    console.log(`Password: ${password}`);
    console.log('Shown once: store it, or change it after logging in.');
  }
} catch (error) {
  console.error(`Could not create the admin: ${error instanceof HTTPException ? error.message : error}`);
  process.exitCode = 1;
} finally {
  await sql.end();
}
