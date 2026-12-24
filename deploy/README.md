# Self-hosted deployment (Linode)

Replaces Supabase with PostgreSQL and our own API (`server/`), behind Caddy
for HTTPS. Everything runs from `docker-compose.yml` in this folder.

```
Notehub ──webhook──▶ Caddy (443) ──/api/*──▶ api (Node, server/) ──▶ db (PostgreSQL 17)
Browser ──────────▶ Caddy        ──/*─────▶ frontend (next phase)
```

## 1. Server

1. Create a Linode: Ubuntu 24.04 LTS, shared CPU, 2–4 GB RAM. Turn on the
   **Backups** add-on.
2. Add a **Cloud Firewall**: allow TCP 80 and 443 from anywhere, TCP 22 only
   from your own IP; drop everything else.
3. Point the portal's DNS record (A, and AAAA if you use IPv6) at the Linode.
4. On the server:
   ```sh
   curl -fsSL https://get.docker.com | sh
   git clone <this repository> /opt/meter-portal
   cd /opt/meter-portal/deploy
   cp .env.example .env && chmod 600 .env   # then fill it in
   ```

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
