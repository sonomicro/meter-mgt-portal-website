# Meter management API

The self-hosted backend that replaces Supabase: Node 22, [Hono](https://hono.dev),
PostgreSQL via [postgres.js](https://github.com/porsager/postgres). Deployment:
[../deploy/README.md](../deploy/README.md).

```
src/
  index.ts          starts the server
  app.ts            routes, CSRF check, error handling, /uploads
  auth.ts           login, sessions (HttpOnly cookie), logins for new users
  access.ts         access rules for the data API (tenant scoping, field lists)
  notehub.ts        Notehub API client (OAuth or token, retries)
  sync.ts           tenant fleets, device fleets, device commands, fleet check
  usage.ts          daily data-usage counters
  webhook/          Notehub event processing (port of notehub-webhook)
  routes/           HTTP endpoints (tenants, devices, data: alerts, groups, leak settings, usage)
  migrate.ts        applies db/migrations/
  cli/              create-admin, import-logos
db/
  00-supabase-compat.sql   auth.uid(), auth.users, roles: lets the Supabase schema load as is
  dev/                     local-only stand-ins for tables missing from supabase/migrations
  migrations/              schema changes from now on
scripts/
  dev-db.sh                 local database from supabase/migrations
  import-from-supabase.sh   production database from the live Supabase one
```

## Local development

```sh
docker run -d --name meter-db -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=meter \
  -p 127.0.0.1:5432:5432 postgres:17
docker run --rm --network host -v "$PWD/..":/work -w /work postgres:17 \
  server/scripts/dev-db.sh postgres://postgres:postgres@127.0.0.1:5432/meter
cp .env.example .env     # set SESSION_SECRET; Notehub values optional
npm install
npm run dev              # http://localhost:3000/api/health
npm run create-admin -- you@example.com "Your Name"   # prints a password
npm test                 # unit tests
TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/meter npm test
                         # also the API tests: every access rule, against that
                         # database (they add data: use a development database)
```

`dev-db.sh` prints some errors from `supabase/migrations/`: that history does
not replay cleanly. That is expected for a development database; production
is imported from Supabase instead.
