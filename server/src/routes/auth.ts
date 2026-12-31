import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import {
  type AppEnv,
  currentUser,
  endSession,
  login,
  LoginError,
  MIN_PASSWORD_LENGTH,
  requireUser,
  type Role,
  setPassword,
  startSession,
} from '../auth.js';
import { jsonBody, rateLimit } from '../http.js';

export const authRoutes = new Hono<AppEnv>();

// 10 attempts per IP every 15 minutes.
authRoutes.post('/login', rateLimit(10, 15 * 60_000), async (c) => {
  const { email, password, role } = await jsonBody<{ email?: string; password?: string; role?: Role }>(c);
  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
    throw new HTTPException(400, { message: 'Email and password are required' });
  }
  if (role !== undefined && role !== 'admin' && role !== 'tenant') {
    throw new HTTPException(400, { message: 'role must be admin or tenant' });
  }
  try {
    const { session, user } = await login(email.trim(), password, role);
    await startSession(c, session);
    return c.json({ user, role: user.role });
  } catch (error) {
    if (error instanceof LoginError) {
      throw new HTTPException(401, { message: error.message });
    }
    throw error;
  }
});

authRoutes.post('/logout', (c) => {
  endSession(c);
  return c.json({ success: true });
});

authRoutes.get('/me', requireUser, async (c) => {
  const user = await currentUser(c.var.session);
  if (!user) {
    endSession(c);
    throw new HTTPException(401, { message: 'Account no longer exists' });
  }
  return c.json({ user, role: user.role });
});

authRoutes.post('/password', requireUser, rateLimit(10, 15 * 60_000), async (c) => {
  const { currentPassword, newPassword } = await jsonBody<{ currentPassword?: string; newPassword?: string }>(c);
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
    throw new HTTPException(400, { message: 'currentPassword and newPassword are required' });
  }
  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    throw new HTTPException(400, { message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters long` });
  }
  if (!(await setPassword(c.var.session.sub, newPassword, currentPassword))) {
    throw new HTTPException(403, { message: 'Current password is wrong' });
  }
  return c.json({ success: true });
});
