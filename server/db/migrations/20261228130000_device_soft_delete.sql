-- Deleting a device in the portal marks it deleted instead of removing it.
--
-- A tenant deleting a device must not remove it from Notehub or lose its
-- history: the device is hidden from the tenant and raises no alerts, while
-- Notehub keeps it and the webhook keeps storing its readings. An admin can
-- restore it, or delete it permanently (which also removes it from Notehub).

ALTER TABLE devices
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz,
  ADD COLUMN IF NOT EXISTS deleted_by uuid REFERENCES auth.users(id) ON DELETE SET NULL;
