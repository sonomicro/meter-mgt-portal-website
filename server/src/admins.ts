import { badRequest } from './access.js';
import { createLogin, MIN_PASSWORD_LENGTH } from './auth.js';
import { sql } from './db.js';

/** Creates an admin with its login. Returns the admins row (without password_hash). */
export async function createAdmin(email: string, password: string, name: string) {
  if (!email.trim()) badRequest('email is required');
  if (!name.trim()) badRequest('name is required');
  if (password.length < MIN_PASSWORD_LENGTH) badRequest(`password must be at least ${MIN_PASSWORD_LENGTH} characters long`);
  return sql.begin(async (tx) => {
    const userId = await createLogin(tx, email.trim(), password, { name: name.trim(), role: 'admin' });
    const [admin] = await tx`
      insert into admins (email, name, user_id, password_hash)
      values (${email.trim()}, ${name.trim()}, ${userId}, '')
      returning id, email, name, created_at, last_login`;
    return admin;
  });
}
