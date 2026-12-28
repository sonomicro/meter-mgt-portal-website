import { api, ApiError } from '../lib/api';
import type { User } from '../types';

// Login against the portal's API. The session is an HttpOnly cookie set by
// the server; the signed-in user is asked from /api/auth/me and kept in
// memory only (no localStorage: the cookie is the source of truth).

interface AuthResponse {
  user: User;
  role: 'admin' | 'tenant';
}

let current: Promise<User | null> | null = null;

export async function signIn(email: string, password: string, role?: 'admin' | 'tenant') {
  const result = await api.post<AuthResponse>('/auth/login', { email, password, role });
  current = Promise.resolve(result.user);
  return result;
}

export async function signOut() {
  current = Promise.resolve(null);
  try {
    await api.post('/auth/logout');
  } catch (error) {
    console.error('Logout request failed:', error);
  }
  return { error: null };
}

/** The signed-in user, or null. Asked from the server once, then remembered until sign-in/out. */
export function getCurrentUser(): Promise<User | null> {
  if (!current) {
    current = api.get<AuthResponse>('/auth/me')
      .then((result) => result.user)
      .catch((error) => {
        if (error instanceof ApiError && error.status === 401) return null;
        current = null; // not signed out, just unreachable: ask again next time
        throw error;
      });
  }
  return current;
}

/** Forgets the remembered user, e.g. after the server reported the session gone. */
export function clearCurrentUser(): void {
  current = Promise.resolve(null);
}

/** Changes the signed-in user's own password. */
export async function updatePassword(currentPassword: string, newPassword: string) {
  await api.post('/auth/password', { currentPassword, newPassword });
}

export class AuthService {
  static signIn(email: string, password: string, role?: 'admin' | 'tenant') {
    return signIn(email, password, role);
  }

  static signOut() {
    return signOut();
  }

  static getCurrentUser() {
    return getCurrentUser();
  }

  static updatePassword(currentPassword: string, newPassword: string) {
    return updatePassword(currentPassword, newPassword);
  }
}
