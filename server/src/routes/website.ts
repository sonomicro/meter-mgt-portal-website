import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { createTransport, type Transporter } from 'nodemailer';
import { config } from '../config.js';
import { clientIp, rateLimit } from '../http.js';

// For the company website, when this server also hosts it. Caddy maps the
// website's own /api/* to /api/website/* (deploy/Caddyfile), so to the
// browser these are https://www.sonomicro.com/api/contact and
// /api/cms/auth: same origin as the website, nothing cross-site.
export const websiteRoutes = new Hono();

const website = config.websiteOrigin;

// ---------------------------------------------------------------------------
// Contact form: POST /api/contact (a plain HTML form). Sends the message as
// email to CONTACT_TO and redirects to the thanks page, or back to the form
// with ?error=1. Replying to the email answers the sender.

let mailer: Transporter | undefined;
function getMailer(): Transporter | undefined {
  const { smtpHost, smtpPort, smtpUser, smtpPassword, to, from } = config.contact;
  if (!smtpHost || !to || !from) return undefined;
  mailer ??= createTransport({
    host: smtpHost,
    port: smtpPort,
    secure: smtpPort === 465,
    // Fail within seconds, not nodemailer's two minutes, so a blocked mail
    // port shows the form's error message instead of a hanging page.
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    ...(smtpUser && { auth: { user: smtpUser, pass: smtpPassword } }),
  });
  return mailer;
}

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const field = (value: unknown, max: number) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

websiteRoutes.post('/contact', rateLimit(10, 10 * 60_000), async (c) => {
  const body = await c.req.parseBody();
  const lang = body.language === 'en' ? 'en' : 'is';
  const prefix = lang === 'en' ? '/en' : '';
  const back = (path: string) => c.redirect(`${prefix}${path}`, 303);

  // Only the website's own form: browsers send Origin with every form post.
  if (!website || c.req.header('origin') !== website) {
    return c.text('Forbidden', 403);
  }
  // The hidden field people never fill in: pretend it worked.
  if (field(body['bot-field'], 1)) return back('/thanks/');

  const name = field(body.name, 200);
  const email = field(body.email, 200);
  const company = field(body.company, 200);
  const message = field(body.message, 5000);
  if (!name || !EMAIL.test(email) || !message) return back('/contact/?error=1');

  const transport = getMailer();
  if (!transport) {
    console.error('contact form: SMTP_HOST, CONTACT_TO or CONTACT_FROM is not set');
    return back('/contact/?error=1');
  }
  try {
    await transport.sendMail({
      from: { name: 'SonoMicro website', address: config.contact.from! },
      to: config.contact.to,
      replyTo: { name, address: email },
      subject: `${lang === 'en' ? 'Enquiry from the website' : 'Fyrirspurn af vefnum'}: ${name}${company ? ` (${company})` : ''}`,
      text: [
        `Name: ${name}`,
        `Email: ${email}`,
        `Company: ${company || '-'}`,
        `Language: ${lang}`,
        '',
        message,
        '',
        `-- Sent from the contact form on ${website}, IP ${clientIp(c)}`,
      ].join('\n'),
    });
  } catch (error) {
    console.error('contact form: sending the email failed:', error);
    return back('/contact/?error=1');
  }
  return back('/thanks/');
});

// ---------------------------------------------------------------------------
// Sign-in for the website's CMS (Decap, GitHub backend), replacing Netlify's
// auth service: GET /api/cms/auth opens GitHub's consent page in the CMS's
// popup, GitHub returns to /api/cms/callback, which hands the token to the
// CMS window with postMessage, in the protocol Decap expects. Needs a GitHub
// OAuth app whose callback URL is <WEBSITE_ORIGIN>/api/cms/callback.

const STATE_COOKIE = 'cms_oauth_state';
const callbackUrl = () => `${website}/api/cms/callback`;

function cmsConfigured(c: Context) {
  if (!website || !config.github.clientId || !config.github.clientSecret) {
    return c.text('The CMS sign-in is not configured (WEBSITE_ORIGIN, GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET)', 503);
  }
  return undefined;
}

websiteRoutes.get('/cms/auth', rateLimit(30, 60_000), (c) => {
  const notReady = cmsConfigured(c);
  if (notReady) return notReady;

  const state = randomBytes(24).toString('hex');
  setCookie(c, STATE_COOKIE, state, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: 'Lax',
    path: '/api/cms', // the path the browser sees (Caddy maps it)
    maxAge: 600,
  });
  const scope = c.req.query('scope') === 'public_repo' ? 'public_repo' : 'repo';
  const url = new URL('/login/oauth/authorize', config.github.oauthUrl);
  url.search = new URLSearchParams({
    client_id: config.github.clientId!,
    redirect_uri: callbackUrl(),
    scope,
    state,
  }).toString();
  return c.redirect(url.toString(), 302);
});

websiteRoutes.get('/cms/callback', rateLimit(30, 60_000), async (c) => {
  const notReady = cmsConfigured(c);
  if (notReady) return notReady;

  const expected = getCookie(c, STATE_COOKIE) ?? '';
  deleteCookie(c, STATE_COOKIE, { path: '/api/cms' });
  const state = c.req.query('state') ?? '';
  const code = c.req.query('code');
  if (!code || !expected || state.length !== expected.length ||
      !timingSafeEqual(Buffer.from(state), Buffer.from(expected))) {
    return popup(c, 'error', { message: 'The sign-in expired or was not started here. Try again.' });
  }

  try {
    const response = await fetch(new URL('/login/oauth/access_token', config.github.oauthUrl), {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: config.github.clientId,
        client_secret: config.github.clientSecret,
        code,
        redirect_uri: callbackUrl(),
      }),
    });
    const data = (await response.json()) as { access_token?: string; error_description?: string };
    if (!response.ok || !data.access_token) {
      throw new Error(data.error_description ?? `GitHub answered ${response.status}`);
    }
    return popup(c, 'success', { token: data.access_token, provider: 'github' });
  } catch (error) {
    console.error('cms sign-in: token exchange failed:', error);
    return popup(c, 'error', { message: 'GitHub sign-in failed. Try again.' });
  }
});

/**
 * The page in the CMS's popup: announces itself to the CMS window, and when
 * the CMS answers, sends it the result. Messages go only to the website's
 * origin, so no other page that opened this one can receive the token.
 */
function popup(c: Context, status: 'success' | 'error', content: Record<string, string>) {
  const message = `authorization:github:${status}:${JSON.stringify(content)}`;
  const script = `
    (function () {
      var origin = ${JSON.stringify(website)};
      var message = ${JSON.stringify(message)};
      function receive(event) {
        if (event.origin !== origin) return;
        window.removeEventListener('message', receive);
        window.opener.postMessage(message, origin);
        setTimeout(function () { window.close(); }, 200);
      }
      if (!window.opener) {
        document.body.textContent = 'Open the sign-in from the CMS page.';
        return;
      }
      window.addEventListener('message', receive);
      window.opener.postMessage('authorizing:github', origin);
    })();`;
  c.header('Cache-Control', 'no-store');
  // The popup must keep its link to the CMS window (window.opener).
  c.header('Cross-Origin-Opener-Policy', 'unsafe-none');
  return c.html(`<!doctype html><html><head><meta charset="utf-8"><title>Signing in…</title></head>
<body><p>Signing in…</p><script>${script.replace(/</g, '\\u003c')}</script></body></html>`);
}
