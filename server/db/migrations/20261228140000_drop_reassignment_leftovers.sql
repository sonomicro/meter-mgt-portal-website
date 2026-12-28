-- One-off cleanup of devices that were moved to another tenant before the API
-- did it on every move (sync.ts dropOtherTenantsSettings), including moves
-- made in the Supabase portal:
--
--   * a device in a fleet group of another tenant leaves that group;
--   * leak settings that another tenant made for a device are deleted.
--
-- Readings, data usage, NFC taps, tenant-wide leak defaults (no device) and
-- the current tenant's own groups and settings are not touched. Prints how
-- many rows it changed.

DO $$
DECLARE
  ungrouped integer;
  removed integer;
BEGIN
  UPDATE devices d SET fleet_group_id = NULL
  FROM fleet_groups g
  WHERE g.id = d.fleet_group_id AND g.tenant_id IS DISTINCT FROM d.tenant_id;
  GET DIAGNOSTICS ungrouped = ROW_COUNT;

  DELETE FROM leak_detection_settings s
  USING devices d
  WHERE d.id = s.device_id AND s.tenant_id IS DISTINCT FROM d.tenant_id;
  GET DIAGNOSTICS removed = ROW_COUNT;

  RAISE NOTICE 'reassignment leftovers: % device(s) taken out of another tenant''s group, % leak setting(s) deleted',
    ungrouped, removed;
END $$;
