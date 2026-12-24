import { config } from './config.js';

const { notehub } = config;

export class NotehubError extends Error {
  constructor(message: string, readonly status: number, readonly body: string) {
    super(message);
  }
}

export function notehubConfigured(): boolean {
  return Boolean(notehub.projectUid && (notehub.authToken || (notehub.clientId && notehub.clientSecret)));
}

/** /v1/projects/{project}/... for the configured project. */
export function projectPath(path: string): string {
  if (!notehub.projectUid) {
    throw new Error('NOTEHUB_PROJECT_UID is not configured');
  }
  return `/v1/projects/${notehub.projectUid}${path}`;
}

let cachedToken: { value: string; expiresAt: number } | null = null;

async function accessToken(): Promise<string> {
  if (notehub.clientId && notehub.clientSecret) {
    if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) {
      return cachedToken.value;
    }
    const response = await fetch(`${notehub.baseUrl}/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: notehub.clientId,
        client_secret: notehub.clientSecret,
      }),
    });
    if (!response.ok) {
      throw new NotehubError(`Notehub token request failed: ${response.status}`, response.status, await response.text());
    }
    const data = (await response.json()) as { access_token: string; expires_in?: number };
    cachedToken = {
      value: data.access_token,
      expiresAt: Date.now() + (data.expires_in ?? 1800) * 1000,
    };
    return cachedToken.value;
  }
  if (notehub.authToken) {
    return notehub.authToken;
  }
  throw new Error('Notehub credentials are not configured (NOTEHUB_CLIENT_ID/SECRET or NOTEHUB_AUTH_TOKEN)');
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Calls the Notehub API. Retries rate limits (429), and network errors on
 * idempotent methods, with exponential backoff. Returns the raw response.
 */
export async function notehubFetch(
  path: string,
  init: { method?: string; body?: unknown } = {},
  maxRetries = 3,
): Promise<Response> {
  const token = await accessToken();
  const body = init.body === undefined
    ? undefined
    : typeof init.body === 'string' ? init.body : JSON.stringify(init.body);

  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(`${notehub.baseUrl}${path}`, {
        method: init.method ?? 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(body !== undefined && { 'Content-Type': 'application/json' }),
        },
        body,
      });
      if (response.status === 429 && attempt < maxRetries) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      if (response.status === 401 && cachedToken) {
        // Revoked or expired early: fetch a new token next time.
        cachedToken = null;
      }
      return response;
    } catch (error) {
      // A POST that failed in flight may still have been applied (a fleet
      // created twice): only repeat idempotent methods.
      if (attempt >= maxRetries || (init.method ?? 'GET') === 'POST') throw error;
      await sleep(1000 * 2 ** attempt);
    }
  }
}

/** Like notehubFetch, but throws NotehubError unless the response is OK, and parses JSON. */
export async function notehubJson<T = any>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const response = await notehubFetch(path, init);
  const text = await response.text();
  if (!response.ok) {
    throw new NotehubError(`Notehub ${init.method ?? 'GET'} ${path} failed: ${response.status} ${text}`, response.status, text);
  }
  return (text ? JSON.parse(text) : {}) as T;
}
