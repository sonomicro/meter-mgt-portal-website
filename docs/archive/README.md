# Archive: Supabase-era docs and scripts

These files describe how the portal worked on Supabase, before it moved to
its own server (PostgreSQL + the API in `server/`, deployed with `deploy/`).
They are kept for reference only: none of them matches the current system,
and the scripts call Supabase edge functions that are no longer used.

| File | What it was |
| --- | --- |
| `ACCESS_CONTROL.md` | Login and access rules in the browser (`secureDatabase.ts`, RLS disabled) |
| `ARCHITECTURE_CHANGE_PLAN.md` | Plan to make Supabase the single source of truth via triggers and edge functions |
| `NOTEHUB_SETUP_GUIDE.md` | Setting up the `notehub-proxy` edge function |
| `QUICK_FIX.md` | Fixing a Notehub 404 from the edge function |
| `README_SETUP.txt`, `SUPABASE_ENV_SETUP.txt` | Edge function environment variables |
| `test-env.html`, `diagnose-notehub.sh`, `test-notehub-proxy.sh` | Test pages and scripts against Supabase |

Where things are now:

- **Login, roles and tenant scoping:** `server/src/auth.ts` and `server/src/access.ts`.
- **Notehub:** `server/src/notehub.ts` and `server/src/webhook/`.
- **Setup and operations:** `server/README.md` and `deploy/README.md`.

The Notehub client ID and secret that these files used to contain have been
removed. They are still in the git history, so treat them as leaked: they
should be revoked in Notehub.
