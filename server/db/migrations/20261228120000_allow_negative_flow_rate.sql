-- Allow negative flow rates.
--
-- Some devices report a negative volume flow rate: occasional backflow, or a
-- sensor fitted or wired the wrong way round (one device reported a negative
-- rate in 163 of 171 notes in a week). The CHECK (flow_rate >= 0) rules made
-- record_flow_note() fail for every such note, so its volume was never stored
-- or added to devices.total_usage. Store the rate as reported instead; a
-- negative value is then visible in the data rather than silently lost.
--
-- total_volume keeps its rule (>= 0): a negative volume would lower
-- total_usage.

ALTER TABLE device_data DROP CONSTRAINT IF EXISTS device_data_flow_rate_valid;
ALTER TABLE devices DROP CONSTRAINT IF EXISTS devices_flow_rate_valid;
