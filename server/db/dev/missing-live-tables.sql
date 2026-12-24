-- LOCAL DEVELOPMENT ONLY.
--
-- These tables exist in the live Supabase database but were created outside
-- supabase/migrations/, so replaying the migrations does not create them. The
-- definitions below are reconstructed from how the code reads and writes
-- them. Production gets the real definitions from the Supabase dump
-- (scripts/import-from-supabase.sh), never from this file.

CREATE TABLE IF NOT EXISTS device_data_usage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id text NOT NULL,           -- the Notehub device UID
  tenant_id uuid REFERENCES tenants(id) ON DELETE SET NULL,
  bytes_received bigint NOT NULL DEFAULT 0,
  event_count integer NOT NULL DEFAULT 0,
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS webhook_usage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  webhook_name text NOT NULL,
  invocation_count integer NOT NULL DEFAULT 0,
  bytes_processed bigint NOT NULL DEFAULT 0,
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS proxy_usage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  proxy_name text NOT NULL,
  request_count integer NOT NULL DEFAULT 0,
  bytes_sent bigint NOT NULL DEFAULT 0,
  bytes_received bigint NOT NULL DEFAULT 0,
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  created_at timestamptz DEFAULT now()
);
