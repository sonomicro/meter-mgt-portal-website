# Self-hosted deployment (Linode)

Replaces Supabase with PostgreSQL and our own API (`server/`), behind Caddy
for HTTPS. Everything runs from `docker-compose.yml` in this folder.

```
Notehub ──webhook──▶ Caddy (443) ──/api/*──▶ api (Node, server/) ──▶ db (PostgreSQL 17)
Browser ──────────▶ Caddy        ──/*─────▶ frontend (next phase)
```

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

Then start everything:

```sh
docker compose up -d --build
curl https://<DOMAIN>/api/health      # {"ok":true}
```

## 3. Run in parallel with Supabase

Until the frontend moves over, Supabase stays the live system. To prove the
new backend on real traffic, send Notehub events to both:

1. Notehub > project > **Routes** > add a route (General HTTP/HTTPS):
   URL `https://<DOMAIN>/api/webhooks/notehub`, header
   `Authorization: Bearer <NOTEHUB_WEBHOOK_SECRET from .env>`, same notefiles
   as the existing Supabase route.
2. Leave the Supabase route as it is.
3. After a few days, compare a device's `total_usage`, `last_seen` and recent
   `device_data` rows in both databases.

At the switch-over (with the frontend phase), run the import once more into a
fresh database so the new one starts from Supabase's final state, then remove
the Supabase route.

## 4. Backups

Linode Backups snapshots the whole disk. Also keep database dumps you can
restore on their own. As root, `crontab -e`:

```
0 3 * * * cd /opt/meter-portal/deploy && docker compose exec -T db pg_dump -U meter -Fc meter > /var/backups/meter-$(date +\%F).dump && find /var/backups -name 'meter-*.dump' -mtime +14 -delete
```

Restore test (do it once): `docker compose exec -T db pg_restore -U meter -d <empty db> < /var/backups/meter-<date>.dump`.
Copy the dumps off the server too (e.g. Linode Object Storage with `rclone`).

## 5. Updates and schema changes

```sh
cd /opt/meter-portal && git pull
cd deploy && docker compose up -d --build
docker compose run --rm api node dist/migrate.js   # applies new files in server/db/migrations/
```

## API endpoints (replacing the Supabase edge functions)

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

Sessions are an HttpOnly cookie, so the browser must call the API on the
same domain, which it will once the frontend is served by Caddy here.
