# Self-hosted deployment (Linode)

Replaces Supabase and Netlify with PostgreSQL, our own API (`server/`) and
the frontend, behind Caddy for HTTPS. Everything runs from
`docker-compose.yml` in this folder.

```
Notehub ──webhook──▶ Caddy (443) ──/api/*, /uploads/*──▶ api (Node, server/) ──▶ db (PostgreSQL 17)
Browser ──────────▶ Caddy        ──everything else──▶ frontend (built into the Caddy image)
```

The frontend is built inside Docker (`web.Dockerfile`: `npm run build`, then
the files and the `Caddyfile` copied into a Caddy image), so
`docker compose up -d --build` deploys the frontend, the API and the Caddy
config together. Unknown paths get `index.html`, so the app's own screens,
including the public NFC page `/s`, work on reload.

## 1. Server

### Create the Linode

1. Create a Linode: Ubuntu 24.04 LTS, shared CPU, 2–4 GB RAM. Turn on the
   **Backups** add-on. Paste your computer's SSH public key into **SSH Keys**
   (see below).
2. Add a **Cloud Firewall**: allow TCP 80 and 443 from anywhere, TCP 22 only
   from your own IP; drop everything else.

### DNS

The auto-assigned IP addresses are fixed for the life of the Linode: they
survive reboots, resizes and rebuilds, and change only if the Linode is
deleted or moved to another data center. (A Linode *reserved IP* keeps the
address across replacing the server; not needed for a single server.)

1. Add an **A record** for the portal's hostname (e.g. `portal.example.com`)
   pointing at the Linode's IPv4 address. Add an **AAAA record** for its IPv6
   address only if the firewall also allows 80/443 over IPv6.
2. Keep the TTL low (e.g. 300) while setting up.
3. Check it resolves before starting Caddy: `dig +short portal.example.com`.
   Caddy gets the HTTPS certificate from Let's Encrypt on its first start,
   which fails until DNS points here and ports 80 and 443 are open.

Reverse DNS only matters for sending email; skip it.

### SSH keys

**To log in to the server**, create the key on your own computer, not on the
server:

```sh
ssh-keygen -t ed25519 -C "laptop -> linode"
ssh-copy-id -i ~/.ssh/id_ed25519.pub root@<linode-ip>   # if not added at creation
```

Once key login works, turn off password logins (keep the current session open
and test a new login before closing it):

```sh
sed -i 's/^#\?PasswordAuthentication .*/PasswordAuthentication no/' /etc/ssh/sshd_config
systemctl restart ssh
```

**For the server to pull this repository**, create a key on the server and
add it as a read-only deploy key:

```sh
ssh-keygen -t ed25519 -C "linode deploy" -f ~/.ssh/id_ed25519 -N ""
cat ~/.ssh/id_ed25519.pub
```

GitHub > `sonomicro/meter-mgt-portal-website` > **Settings > Deploy keys >
Add deploy key**: paste it, leave "Allow write access" off. A deploy key gives
access to this one repository only, and GitHub accepts a key as deploy key on
one repository only. Test with `ssh -T git@github.com`.

### Install

```sh
curl -fsSL https://get.docker.com | sh
git clone git@github.com:sonomicro/meter-mgt-portal-website.git /opt/meter-portal
cd /opt/meter-portal/deploy
cp .env.example .env && chmod 600 .env   # then fill it in: see below
```

### Fill in `.env`

| Variable | Value |
|---|---|
| `DOMAIN` | The hostname the A record points to, e.g. `portal.example.com`: no `https://`, no trailing slash. |
| `POSTGRES_PASSWORD` | `openssl rand -hex 24`. Hex, because the password goes inside a database URL where `@`, `/` or `:` would break it. |
| `SESSION_SECRET` | `openssl rand -hex 32`. Signs login cookies; changing it logs everyone out. |
| `SESSION_HOURS` | How long a login lasts; default 12. |
| `NOTEHUB_PROJECT_UID` | The project UID (`app:...`), from the project's Settings in Notehub. |
| `NOTEHUB_CLIENT_ID`, `NOTEHUB_CLIENT_SECRET` | Notehub API client credentials. Create new ones for this server: the old client secret was committed to this repository's `.env.example` and should be treated as leaked, then deleted in Notehub once nothing uses it. |
| `NOTEHUB_AUTH_TOKEN` | Only instead of the client ID and secret; otherwise leave empty. |
| `NOTEHUB_WEBHOOK_SECRET` | `openssl rand -hex 32`. The same value goes in the Notehub route's `Authorization: Bearer` header (step 3). Without it the webhook refuses every call. |

All three random values at once:

```sh
echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)"
echo "SESSION_SECRET=$(openssl rand -hex 32)"
echo "NOTEHUB_WEBHOOK_SECRET=$(openssl rand -hex 32)"
```

Leave out `DATABASE_URL`, `PORT` and `TRUST_PROXY` (set by
`docker-compose.yml`), `COOKIE_SECURE` (must stay unset in production so
cookies are marked Secure) and `ALLOWED_ORIGINS` (only needed if the frontend
is ever served from a different domain than the API). Never commit `.env`.

Check it: `docker compose config -q && echo ok` reports any missing value.

## 2. Import the Supabase database

Do this into an empty database, before the API starts:

```sh
docker compose up -d db
export SOURCE_DB_URL='postgresql://postgres.<ref>:<password>@<host>:5432/postgres'  # Supabase > Connect > Session pooler
export TARGET_DB_URL="postgres://meter:$(grep ^POSTGRES_PASSWORD .env | cut -d= -f2)@127.0.0.1:5432/meter"
docker run --rm --network host -e SOURCE_DB_URL -e TARGET_DB_URL \
  -v /opt/meter-portal:/work -w /work postgres:17 server/scripts/import-from-supabase.sh
```

The script copies the users (with their password hashes, so everyone keeps
their password), the whole `public` schema with its data, and finishes by
comparing row counts table by table. It stops with an error if any differ.

Then start everything, apply the schema changes made since Supabase, and copy
the tenant logos out of Supabase Storage:

```sh
docker compose up -d --build
curl https://<DOMAIN>/api/health      # {"ok":true}
docker compose run --rm api node dist/migrate.js
docker compose run --rm api node dist/cli/import-logos.js
```

The users keep their passwords. If no admin can log in, make one (the
password is printed once; or set it with `-e ADMIN_PASSWORD=...`):

```sh
docker compose run --rm api node dist/cli/create-admin.js you@example.com "Your Name"
```

## 3. Run in parallel with Supabase

Until the switch-over, Supabase and the Netlify site stay the live system.
The portal on `https://<DOMAIN>` is a full second copy: log in there with the
same accounts (the import copied the passwords). To prove the new backend on
real traffic, send Notehub events to both:

1. Notehub > project > **Routes** > add a route (General HTTP/HTTPS):
   URL `https://<DOMAIN>/api/webhooks/notehub`, header
   `Authorization: Bearer <NOTEHUB_WEBHOOK_SECRET from .env>`, same notefiles
   as the existing Supabase route.
2. Leave the Supabase route as it is.
3. After a few days, compare a device's `total_usage`, `last_seen` and recent
   `device_data` rows in both databases.

### Switch-over

1. Point the final domain (e.g. `portal.sonomicro.com`) at the Linode and set
   `DOMAIN` in `.env` to it; `docker compose up -d` gets its certificate.
2. Turn off the Supabase route in Notehub; keep the one to `<DOMAIN>`.
3. Import Supabase's final state, keeping what only this server has (below).
4. Turn the Netlify site into the redirect below.
5. Rotate the secrets that were ever shared or committed (Supabase keys,
   the old Notehub client secret, the database password), then pause or
   delete the Supabase project once nothing uses it.

### Re-import at switch-over

Turn off the Supabase route in Notehub first, so Supabase stops changing.
The import goes into a second database, `meter_new`, while the portal keeps
running; then, with the API stopped for a minute, `carry-over-from-old.sql`
copies in what only this server received (readings since the Supabase route
was turned off, the negative flow rates Supabase rejected, auto-registered
devices, alerts, NFC taps, newer device status), and the two are swapped.
Supabase wins for everything people edit: changes made only in the new
portal (including admins made with `create-admin`) are not kept. Notehub
retries the events it sends while the API is stopped.

```sh
cd /opt/meter-portal && git pull && cd deploy && docker compose up -d --build
PW=$(grep ^POSTGRES_PASSWORD .env | cut -d= -f2)

# 1. A backup of the current database
docker compose exec -T db pg_dump -U meter -Fc meter > ~/meter-before-reimport.dump

# 2. Import Supabase into meter_new (in the password, write % as %25 and @ as %40)
docker compose exec db createdb -U meter meter_new
export SOURCE_DB_URL='postgresql://postgres.<ref>:<password>@<host>:5432/postgres'
export TARGET_DB_URL="postgres://meter:$PW@127.0.0.1:5432/meter_new"
docker run --rm --network host -e SOURCE_DB_URL -e TARGET_DB_URL \
  -v /opt/meter-portal:/work -w /work postgres:17 server/scripts/import-from-supabase.sh

# 3. Schema changes and logos, on meter_new
docker compose run --rm -e DATABASE_URL="postgres://meter:$PW@db:5432/meter_new" api node dist/migrate.js
docker compose run --rm -e DATABASE_URL="postgres://meter:$PW@db:5432/meter_new" api node dist/cli/import-logos.js

# 4. Stop the API, carry over this server's own data, swap the databases
docker compose stop api
docker compose exec -T db sh -c 'psql -U meter -d meter_new -v ON_ERROR_STOP=1 -v old_db=meter -v pw="$POSTGRES_PASSWORD"' \
  < ../server/scripts/carry-over-from-old.sql
docker compose exec db psql -U meter -d postgres \
  -c 'ALTER DATABASE meter RENAME TO meter_old' -c 'ALTER DATABASE meter_new RENAME TO meter'
docker compose up -d api
curl https://<DOMAIN>/api/health
```

If something is wrong, go back: `docker compose stop api`, rename `meter`
to `meter_new` and `meter_old` to `meter`, and start the API. Once all is
well (after a week or so): `docker compose exec db dropdb -U meter meter_old`.

### The NFC page and the old Netlify address

Meters write `sonomicro-management.netlify.app/s?...` into their NFC tag
(firmware: `sono_app/services/nfc/nfc_data_serializer.c`), so phones keep
opening that address after the move. **Do not delete the Netlify site.**
`netlify.toml` at the repository root makes the Netlify site publish only
`deploy/netlify-redirect/_redirects`, which forwards every address to the new
domain (Netlify passes the query string on, which carries the snapshot). It
takes effect when Netlify next deploys the branch it builds from (usually
`main`). If the domain changes, change it in that file.

The `/s` page needs no login, and its tap counter (`POST /api/public/nfc-tap`)
none either. Later, point the firmware at the new domain (ideally as a
setting); a meter rewrites its tag on every tap, so updated meters switch at
once. Use the final domain, never a test one such as sslip.io.

## 4. Backups

`deploy/backup.sh` writes a dump of the database (`meter-<date>.dump`) and a
tar of the uploaded logos (`uploads-<date>.tar.gz`) to
`/var/backups/meter-portal`, checks that the dump can be read, and deletes
files older than 14 days. It logs one line per run.

**Set it up** (as root on the server):

```sh
/opt/meter-portal/deploy/backup.sh          # a first run by hand: "backup ok: ..."
ls -lh /var/backups/meter-portal
crontab -e
```

and add (every night at 03:15, server time):

```
15 3 * * * /opt/meter-portal/deploy/backup.sh >> /var/log/meter-backup.log 2>&1
```

Check it the next morning: `tail /var/log/meter-backup.log`.

**Optional settings** in `deploy/.env`:

- `BACKUP_DIR`, `BACKUP_KEEP_DAYS`: where the files go (default
  `/var/backups/meter-portal`) and for how many days they are kept (default 14).
- `BACKUP_PING_URL`: a check URL from [healthchecks.io](https://healthchecks.io)
  (free). The script calls it after each backup, and `<url>/fail` when one
  fails; healthchecks.io emails you when a backup fails or does not run at all.
- `BACKUP_RCLONE_REMOTE`: also copy the files off the server, e.g. to a Linode
  Object Storage bucket: install rclone (`apt install rclone`), set up the
  bucket as a remote with `rclone config`, then set e.g.
  `BACKUP_RCLONE_REMOTE=linode:meter-backups`. Copies there are deleted after
  the same number of days.

The dumps only protect against mistakes and a broken database while the
server itself is fine. To survive losing the server, also turn on **Linode
Backups** (Linode > the server > Backups: daily snapshots of the whole disk,
dumps included), or use `BACKUP_RCLONE_REMOTE`.

**Restore.** Check the backups once by restoring one into a spare database:

```sh
cd /opt/meter-portal/deploy
docker compose exec db createdb -U meter restore_test
docker compose exec -T db pg_restore -U meter -d restore_test --no-owner \
  < /var/backups/meter-portal/meter-<date>.dump
docker compose exec db psql -U meter -d restore_test -c 'select count(*) from device_data'
docker compose exec db dropdb -U meter restore_test
```

To restore it for real, restore into `meter_restored` the same way, then stop
the API and swap the databases as in "Re-import at switch-over" (rename `meter`
to `meter_broken` and `meter_restored` to `meter`). Readings that arrived after
the dump are lost, unless they are still in `meter_broken`. The logos:

```sh
docker compose exec -T api tar -C /data -xzf - < /var/backups/meter-portal/uploads-<date>.tar.gz
```

## 5. Updates and schema changes

```sh
cd /opt/meter-portal && git pull
cd deploy && docker compose up -d --build
docker compose run --rm api node dist/migrate.js   # applies new files in server/db/migrations/
```

`--build` rebuilds the frontend and the API from what `git pull` fetched;
without it the containers keep the old code (`docker compose run` never
builds). The `Caddyfile` is built into the Caddy image too, so a change to it
also needs `--build`.

## 6. The company website

The company website (repository `sonomicro/website`) runs on this server too,
in its own container from its own compose project in `/opt/sonomicro-website`.
This stack's Caddy serves both, by name: `DOMAIN` (the portal) and
`WEBSITE_DOMAIN` (the website, forwarded to the `website` container over the
`sonomicro-web` network that this stack creates). On the website's address
Caddy also maps `/api/*` to the API's `/api/website/*`: the contact form
(`/api/contact`, sent as email) and the CMS's GitHub sign-in (`/api/cms/*`).
Nothing else of the API is reachable there. Without `WEBSITE_DOMAIN`, the
portal runs as before.

### Accounts to set up first

- **Email (Google Workspace):** pick the account that sends the form, e.g.
  `contact@sonomicro.com`. With 2-Step Verification on, create an app password
  at myaccount.google.com/apppasswords. Then `SMTP_HOST=smtp.gmail.com`,
  `SMTP_PORT=465`, `SMTP_USER` and `CONTACT_FROM` that address,
  `SMTP_PASSWORD` the app password (no spaces), `CONTACT_TO` who receives
  the messages.
- **GitHub OAuth app** for the CMS (GitHub > the sonomicro organization >
  Settings > Developer settings > OAuth Apps > New): homepage
  `https://www.sonomicro.com`, callback URL `<WEBSITE_ORIGIN>/api/cms/callback`
  (while testing: `https://website.85-159-209-33.sslip.io/api/cms/callback`;
  change it at the switch). `GITHUB_CLIENT_ID`, and a new client secret as
  `GITHUB_CLIENT_SECRET`.

### Install and test on a test address

`website.85-159-209-33.sslip.io` already points at the server. In `.env`:

```
WEBSITE_DOMAIN=website.85-159-209-33.sslip.io
WEBSITE_ORIGIN=https://website.85-159-209-33.sslip.io
SMTP_HOST=smtp.gmail.com
...                                   # the rest, as above
```

```sh
cd /opt/meter-portal && git pull && cd deploy && docker compose up -d --build

# A private repository needs its own read-only deploy key (GitHub allows a
# key on one repository only): add the .pub as a deploy key of sonomicro/website.
ssh-keygen -t ed25519 -f ~/.ssh/website_deploy -N "" -C "linode website"
cat >> ~/.ssh/config <<'CONF'
Host github-website
  HostName github.com
  IdentityFile ~/.ssh/website_deploy
CONF
git clone git@github-website:sonomicro/website.git /opt/sonomicro-website
cd /opt/sonomicro-website
git checkout linode-hosting           # until it is merged; then main
./deploy.sh
```

Check `https://website.85-159-209-33.sslip.io`: a few pages, an old address
(`/FAQ` goes to `/faq/`), the contact form (the email arrives; replying
answers the sender) and `/admin/` (Login with GitHub).

### Deploys from GitHub

`.github/workflows/deploy.yml` in the website repository runs `deploy.sh` here
after every push to `main`, the CMS's commits included. Give it a key that can
run nothing else:

```sh
ssh-keygen -t ed25519 -f ~/github-actions-key -N "" -C "github actions website deploy"
echo "restrict,command=\"/opt/sonomicro-website/deploy.sh\" $(cat ~/github-actions-key.pub)" >> ~/.ssh/authorized_keys
cat ~/github-actions-key              # -> secret DEPLOY_SSH_KEY, then: rm ~/github-actions-key*
```

In the website repository > Settings > Secrets and variables > Actions, add
`DEPLOY_SSH_KEY`, `DEPLOY_HOST` (`85.159.209.33`) and `DEPLOY_KNOWN_HOSTS`
(the output of `ssh-keyscan 85.159.209.33`, run on your own computer). Test
with Actions > Deploy > Run workflow.

### Switch the domain

1. A day before, lower the TTL of the `sonomicro.com` records in Squarespace
   (e.g. 5 minutes), so the switch takes effect quickly.
2. Merge `linode-hosting` into `main` in the website repository, and on the
   server `cd /opt/sonomicro-website && git checkout main && ./deploy.sh`.
3. DNS (Squarespace > sonomicro.com > DNS): the `@` A record (now Render's
   `216.24.57.1`) to `85.159.209.33`, and `www` (A to `85.159.209.33`, or
   CNAME to `sonomicro.com`), replacing what points elsewhere. Leave the MX,
   TXT and other email records alone.
4. In `.env`: `WEBSITE_DOMAIN=www.sonomicro.com, sonomicro.com` and
   `WEBSITE_ORIGIN=https://www.sonomicro.com`; `docker compose up -d`. Caddy
   gets the certificates once the DNS points here (it retries by itself).
5. Change the GitHub OAuth app's callback URL to
   `https://www.sonomicro.com/api/cms/callback`.
6. Turn off the old site on Render, and the website's Netlify site (export
   any form submissions stored there first).

## Working on the frontend locally

```sh
npm install
npm run dev                                                # uses an API on http://localhost:3000 (server/README.md)
API_TARGET=https://85-159-209-33.sslip.io npm run dev      # or the server's (live!) data
```

The dev server forwards `/api` and `/uploads` to `API_TARGET`, so the
browser sees a single address and the session cookie works as in
production.

## API endpoints

Everything but the webhook, `/api/public/*` and `/api/website/*` (the company
website's contact form and CMS sign-in, section 6) needs the session cookie.
Tenants are always limited to their own tenant, its devices and their data,
whatever ids or filters they send; admins reach everything.

### Data (replacing the frontend's direct Supabase queries)

| Endpoint | Who |
|---|---|
| `GET /api/tenants` (with `devices_count`, `total_usage`, `active_alerts`), `GET /api/tenants/:id` | admin; tenant: itself |
| `POST /api/tenants` `{name, email, company, password, phone?, address?, plan?}`: login, tenant and Notehub fleet | admin |
| `PATCH /api/tenants/:id` (admin may also send `status`, `plan`, `email`, `password`) | admin; tenant: own name, company, phone, address |
| `DELETE /api/tenants/:id` (its devices stay, unassigned) | admin |
| `PUT /api/tenants/:id/logo` (multipart, field `file`, PNG/JPEG/WebP/GIF, max 2 MB), `DELETE` | admin; tenant: own |
| `GET /api/devices[?tenant_id=][&deleted=only\|include]`, `GET /api/devices/:id` (with computed status) | admin; tenant: own, never deleted ones |
| `POST /api/devices`, `PATCH /api/devices/:id` | admin; tenant: own devices, not `tenant_id` |
| `DELETE /api/devices/:id`: marks it deleted (hidden from the tenant, no alerts; Notehub untouched, readings still stored) | admin; tenant: own |
| `POST /api/devices/:id/restore`; `DELETE /api/devices/:id?permanent=true`: removes it, its history and its Notehub device | admin |
| `POST /api/devices/assign` `{device_ids, tenant_id \| null}`: also moves the Notehub fleet | admin |
| `GET /api/readings?from=&to=[&device_id=\|&tenant_id=]` | admin; tenant: own |
| `GET /api/devices/:id/env?from=&to=`, `GET /api/devices/:id/quality?from=&to=` | admin; tenant: own |
| `GET /api/alerts[?tenant_id=]`, `POST /api/alerts/:id/resolve`, `DELETE /api/alerts/:id` | admin; tenant: own |
| `GET\|POST /api/fleet-groups`, `PATCH\|DELETE /api/fleet-groups/:id` | admin; tenant: own |
| `GET /api/leak-settings?tenant_id=&device_id=`, `PUT /api/leak-settings` `{device_id \| null, ...}` | admin; tenant: own |
| `GET /api/usage/devices\|webhooks\|proxy?from=&to=` | admin |
| `GET\|POST /api/admin/admins` | admin |
| `/uploads/tenant-logos/...` (the logo files) | anyone |

### Replacing the Supabase edge functions and Auth

| Supabase function       | New endpoint                                   | Who            |
|-------------------------|------------------------------------------------|----------------|
| `notehub-webhook`       | `POST /api/webhooks/notehub`                   | Notehub (secret) |
| `tenant-sync`           | `POST /api/notehub/tenants/:id/sync` `{operation}` | admin       |
| `device-sync`           | `POST /api/notehub/devices/:id/sync` `{operation}` | admin       |
| `device-command`        | `POST /api/notehub/devices/:id/commands` `{command_type, payload}` | admin; tenant: `env_variable` on own devices |
| `admin-sync-devices`    | `GET\|POST /api/notehub/fleet-sync?action=status\|sync` | admin   |
| `notehub-proxy`         | `/api/notehub/proxy/v1/projects/<project>/...` | admin          |
| `record-nfc-tap`        | `POST /api/public/nfc-tap`                     | anyone (rate limited) |
| `admin-reset-password`  | `POST /api/admin/tenants/:id/password`         | admin          |
| Supabase Auth sign-in   | `POST /api/auth/login`, `/logout`, `GET /me`, `POST /password` | — |
| `legacy-auth-migrate`   | built into `/api/auth/login`                   | —              |
| `setup-initial-users`   | not ported (demo seed data)                    | —              |

Sessions are an HttpOnly cookie, so the browser calls the API on the same
domain: Caddy serves both here, and `npm run dev` proxies `/api`.
