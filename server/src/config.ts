// All configuration comes from environment variables (see .env.example).

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

function optional(name: string): string | undefined {
  return process.env[name] || undefined;
}

const sessionSecret = required('SESSION_SECRET');
if (sessionSecret.length < 32) {
  throw new Error('SESSION_SECRET must be at least 32 characters (use: openssl rand -hex 32)');
}

export const config = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: required('DATABASE_URL'),

  // Signs the session cookie.
  sessionSecret,
  sessionHours: Number(process.env.SESSION_HOURS ?? 12),
  // Set to false only for local development over plain http.
  cookieSecure: process.env.COOKIE_SECURE !== 'false',

  // Origins allowed to make state-changing requests with the session cookie,
  // e.g. https://portal.example.com. Empty: same-origin requests only.
  allowedOrigins: (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean),

  // Where uploaded files (tenant logos) are stored; served at /uploads/.
  uploadDir: process.env.UPLOAD_DIR ?? './uploads',

  // The company website (deploy/README.md, "The company website"), when this
  // server also hosts it: its origin, e.g. https://www.sonomicro.com, is where
  // contact-form replies redirect and the only page the CMS login talks to.
  websiteOrigin: optional('WEBSITE_ORIGIN')?.replace(/\/+$/, ''),

  // The website's contact form is sent as email through this SMTP server
  // (e.g. Google Workspace: smtp.gmail.com, 465, an account and its app
  // password) to CONTACT_TO.
  contact: {
    to: optional('CONTACT_TO'),
    from: optional('CONTACT_FROM') ?? optional('SMTP_USER'),
    smtpHost: optional('SMTP_HOST'),
    smtpPort: Number(process.env.SMTP_PORT ?? 465),
    smtpUser: optional('SMTP_USER'),
    smtpPassword: optional('SMTP_PASSWORD'),
  },

  // GitHub OAuth app for the website's CMS (Decap) to sign editors in.
  github: {
    clientId: optional('GITHUB_CLIENT_ID'),
    clientSecret: optional('GITHUB_CLIENT_SECRET'),
    // Only changed by tests.
    oauthUrl: process.env.GITHUB_OAUTH_URL ?? 'https://github.com',
  },

  notehub: {
    baseUrl: process.env.NOTEHUB_BASE_URL ?? 'https://api.notefile.net',
    projectUid: optional('NOTEHUB_PROJECT_UID'),
    // Either a personal access token, or OAuth client credentials from
    // Notehub project settings (preferred: tokens are fetched and renewed).
    authToken: optional('NOTEHUB_AUTH_TOKEN'),
    clientId: optional('NOTEHUB_CLIENT_ID'),
    clientSecret: optional('NOTEHUB_CLIENT_SECRET'),
    // The bearer token Notehub sends with webhook calls (route settings).
    webhookSecret: optional('NOTEHUB_WEBHOOK_SECRET'),
  },
};
