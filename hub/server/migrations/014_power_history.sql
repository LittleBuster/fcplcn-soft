CREATE TABLE IF NOT EXISTS hub_power_intervals (
  device_id TEXT NOT NULL,
  line_id TEXT NOT NULL,
  start_ms BIGINT NOT NULL,
  end_ms BIGINT NOT NULL CHECK (end_ms >= start_ms),
  device_name TEXT NOT NULL,
  line_name TEXT NOT NULL,
  enabled BOOLEAN NOT NULL,
  input_ids TEXT[] NOT NULL CHECK (cardinality(input_ids) IN (1, 3)),
  phase_present BOOLEAN[] NOT NULL CHECK (cardinality(phase_present) = cardinality(input_ids)),
  phase_alarms BOOLEAN[] NOT NULL CHECK (cardinality(phase_alarms) = cardinality(input_ids)),
  PRIMARY KEY (device_id, line_id, start_ms)
);
CREATE INDEX IF NOT EXISTS hub_power_intervals_retention ON hub_power_intervals(end_ms);
