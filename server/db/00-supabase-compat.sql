-- Supabase compatibility layer for a plain PostgreSQL server.
--
-- The schema in supabase/migrations/ (and a pg_dump of the live Supabase
-- database) refers to a few things that only exist on Supabase: the auth
-- schema, auth.uid()/auth.jwt(), the anon/authenticated/service_role roles and
-- the extensions schema. This file creates minimal stand-ins for them so the
-- migrations and the dump load unchanged.
--
-- auth.users stays the user store: the backend checks passwords against its
-- bcrypt hashes (the same hashes Supabase Auth wrote, so users keep their
-- passwords after the move).
--
-- The backend connects as the table owner, so row level security does not
-- apply to it: access control lives in the API. auth.uid() still works inside
-- a transaction that sets request.jwt.claim.sub (see withUser() in src/db.ts),
-- for SQL functions such as is_admin() and get_user_tenant_id().

-- Roles the migrations GRANT to; nobody logs in as them.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN BYPASSRLS;
  END IF;
END
$$;

-- Supabase installs extensions into their own schema.
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;

-- Functions the migrations call without a schema (gen_salt, crypt, and uid()
-- in some older policies) must resolve too.
DO $$
BEGIN
  EXECUTE format('ALTER DATABASE %I SET search_path = public, extensions, auth', current_database());
END
$$;
SET search_path = public, extensions, auth;

CREATE SCHEMA IF NOT EXISTS auth;

-- The columns of Supabase's auth.users that the migrations write and the
-- data import copies. Other GoTrue columns are not needed.
CREATE TABLE IF NOT EXISTS auth.users (
  instance_id uuid,
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  aud varchar(255),
  role varchar(255),
  email varchar(255) UNIQUE,
  encrypted_password varchar(255),
  email_confirmed_at timestamptz,
  last_sign_in_at timestamptz,
  confirmation_token varchar(255),
  recovery_token varchar(255),
  raw_app_meta_data jsonb,
  raw_user_meta_data jsonb,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;

CREATE OR REPLACE FUNCTION auth.role() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claim.role', true), '')
$$;

CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb)
$$;

GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
