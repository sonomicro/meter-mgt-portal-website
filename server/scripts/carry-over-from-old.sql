-- Copies what only the running self-hosted database has into a database
-- freshly imported from Supabase, before the two are swapped (deploy/README.md,
-- "Switch-over"). Run it against the NEW database, with the API stopped:
--
--   docker compose exec -T db sh -c 'psql -U meter -d meter_new -v ON_ERROR_STOP=1 \
--     -v old_db=meter -v pw="$POSTGRES_PASSWORD"' < ../server/scripts/carry-over-from-old.sql
--
-- Supabase is the source for everything people edit (tenants, devices,
-- groups, settings, alerts). From the old database it adds only what the
-- webhook and the public NFC page wrote that Supabase does not have:
--   * devices auto-registered from Notehub that Supabase never saw;
--   * flow notes, replayed through record_flow_note() in time order, so
--     total_usage, flow_rate and avg_flow_rate add up (this includes the
--     negative flow rates Supabase rejected);
--   * env and quality readings, by (device, Notehub event);
--   * alerts raised after Supabase's last reading, and NFC taps;
--   * newer device status (last seen, battery, signal, env, quality).
-- Data usage counters for the gap are not copied.
--
-- Devices are matched by notehub_device_uid (else device_id), since a device
-- auto-registered on both sides has a different id in each. Running it twice
-- adds nothing new.

\set ON_ERROR_STOP on
BEGIN;

CREATE EXTENSION IF NOT EXISTS postgres_fdw;
CREATE SERVER carry_old FOREIGN DATA WRAPPER postgres_fdw
  OPTIONS (host 'localhost', dbname :'old_db');
CREATE USER MAPPING FOR CURRENT_USER SERVER carry_old
  OPTIONS (user 'meter', password :'pw');
CREATE SCHEMA carry_old;
IMPORT FOREIGN SCHEMA public
  LIMIT TO (devices, device_data, device_env_data, device_quality_data, alerts, nfc_taps)
  FROM SERVER carry_old INTO carry_old;

-- 1. Devices that exist only in the old database.
INSERT INTO devices
SELECT o.* FROM carry_old.devices o
WHERE NOT EXISTS (
  SELECT 1 FROM devices n
  WHERE n.id = o.id
     OR (o.notehub_device_uid IS NOT NULL AND n.notehub_device_uid = o.notehub_device_uid)
     OR n.device_id = o.device_id);

-- Their totals and flow fields are rebuilt by replaying their notes below.
UPDATE devices n SET total_usage = 0, flow_rate = 0, avg_flow_rate = 0
WHERE NOT EXISTS (SELECT 1 FROM device_data d WHERE d.device_id = n.id)
  AND EXISTS (SELECT 1 FROM carry_old.device_data o WHERE o.device_id = n.id);

-- old device id -> new device id
CREATE TEMP TABLE device_map AS
SELECT DISTINCT ON (o.id) o.id AS old_id, n.id AS new_id
FROM carry_old.devices o
JOIN devices n ON n.id = o.id
   OR (o.notehub_device_uid IS NOT NULL AND n.notehub_device_uid = o.notehub_device_uid)
   OR n.device_id = o.device_id
ORDER BY o.id, (n.id = o.id) DESC, (n.notehub_device_uid = o.notehub_device_uid) DESC;

-- When Supabase stored its last reading: alerts raised after it only reached
-- the old database (earlier ones Supabase has, or an admin removed).
SELECT COALESCE(max(created_at), '-infinity') AS cutoff FROM device_data \gset

-- 2. Flow notes, oldest first. device_data keeps volume * volume_scale.
DO $$
DECLARE
  r record;
  added integer := 0;
BEGIN
  FOR r IN
    SELECT m.new_id, o.timestamp, o.flow_rate, o.total_volume / NULLIF(o.volume_scale, 0) AS volume,
           o.period_s, o.notehub_event
    FROM carry_old.device_data o JOIN device_map m ON m.old_id = o.device_id
    WHERE o.notehub_event IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM device_data n
                      WHERE n.device_id = m.new_id AND n.notehub_event = o.notehub_event)
    ORDER BY o.timestamp
  LOOP
    IF record_flow_note(r.new_id, r.timestamp, r.flow_rate, COALESCE(r.volume, 0), r.period_s, r.notehub_event) THEN
      added := added + 1;
    END IF;
  END LOOP;
  RAISE NOTICE 'flow notes added: %', added;
END $$;

-- 3. Env and quality readings: every column but id, with the device mapped.
DO $$
DECLARE
  t text;
  cols text;
  added integer;
BEGIN
  FOREACH t IN ARRAY ARRAY['device_env_data', 'device_quality_data'] LOOP
    SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position) INTO cols
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = t AND column_name NOT IN ('id', 'device_id');
    EXECUTE format(
      'INSERT INTO public.%1$I (device_id, %2$s)
       SELECT m.new_id, %3$s FROM carry_old.%1$I o JOIN device_map m ON m.old_id = o.device_id
       WHERE o.notehub_event IS NOT NULL
       ON CONFLICT (device_id, notehub_event) DO NOTHING',
      t, cols, regexp_replace(cols, '(^|, )', '\1o.', 'g'));
    GET DIAGNOSTICS added = ROW_COUNT;
    RAISE NOTICE '% rows added: %', t, added;
  END LOOP;
END $$;

-- 4. Alerts raised after the cutoff, and NFC taps Supabase does not have.
INSERT INTO alerts (device_id, type, message, severity, resolved, created_at, resolved_at)
SELECT m.new_id, o.type, o.message, o.severity, o.resolved, o.created_at, o.resolved_at
FROM carry_old.alerts o JOIN device_map m ON m.old_id = o.device_id
WHERE o.created_at > :'cutoff'
  AND NOT EXISTS (SELECT 1 FROM alerts n
                  WHERE n.device_id = m.new_id AND n.type = o.type AND n.created_at = o.created_at);

INSERT INTO nfc_taps (id, device_id, tenant_id, flow_value, flow_unit, timestamp, tap_timestamp,
                      ip_address, user_agent, location, created_at)
SELECT o.id, m.new_id, n.tenant_id, o.flow_value, o.flow_unit, o.timestamp, o.tap_timestamp,
       o.ip_address, o.user_agent, o.location, o.created_at
FROM carry_old.nfc_taps o
JOIN device_map m ON m.old_id = o.device_id
JOIN devices n ON n.id = m.new_id
WHERE NOT EXISTS (SELECT 1 FROM nfc_taps x WHERE x.id = o.id);

-- 5. Newer device status. Flow fields and totals came from the replay above.
UPDATE devices n SET
  status = o.status,
  last_seen = GREATEST(n.last_seen, o.last_seen),
  battery_level = o.battery_level,
  battery_voltage_mv = o.battery_voltage_mv,
  battery_present = o.battery_present,
  battery_board = o.battery_board,
  signal_strength = o.signal_strength,
  firmware_version = o.firmware_version,
  uptime_s = o.uptime_s,
  last_reset_cause = o.last_reset_cause,
  health_updated_at = o.health_updated_at,
  ambient_temperature_c = o.ambient_temperature_c,
  ambient_humidity_rh = o.ambient_humidity_rh,
  env_updated_at = o.env_updated_at,
  quality_score = o.quality_score,
  quality_error_pct = o.quality_error_pct,
  quality_updated_at = o.quality_updated_at,
  last_nfc_tap = GREATEST(n.last_nfc_tap, o.last_nfc_tap)
FROM carry_old.devices o JOIN device_map m ON m.old_id = o.id
WHERE n.id = m.new_id AND o.last_seen > COALESCE(n.last_seen, '-infinity');

SELECT count(*) AS devices_matched FROM device_map;

DROP SCHEMA carry_old CASCADE;
DROP USER MAPPING FOR CURRENT_USER SERVER carry_old;
DROP SERVER carry_old;
DROP EXTENSION postgres_fdw;
COMMIT;
