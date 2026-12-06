CREATE TABLE IF NOT EXISTS hub_thermostat_series (
  device_id TEXT NOT NULL,
  thermostat_id TEXT NOT NULL,
  device_name TEXT NOT NULL,
  thermostat_name TEXT NOT NULL,
  seen_ms BIGINT NOT NULL,
  PRIMARY KEY (device_id, thermostat_id)
);
CREATE INDEX IF NOT EXISTS hub_thermostat_series_retention ON hub_thermostat_series(seen_ms);

CREATE TABLE IF NOT EXISTS hub_thermostat_intervals (
  device_id TEXT NOT NULL,
  thermostat_id TEXT NOT NULL,
  start_ms BIGINT NOT NULL,
  end_ms BIGINT NOT NULL CHECK (end_ms >= start_ms),
  setpoint_c DOUBLE PRECISION,
  relay_on BOOLEAN,
  temperature_available BOOLEAN NOT NULL,
  PRIMARY KEY (device_id, thermostat_id, start_ms)
);
CREATE INDEX IF NOT EXISTS hub_thermostat_intervals_retention ON hub_thermostat_intervals(end_ms);

CREATE TABLE IF NOT EXISTS hub_thermostat_points (
  device_id TEXT NOT NULL,
  thermostat_id TEXT NOT NULL,
  at_ms BIGINT NOT NULL,
  temperature_c DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (device_id, thermostat_id, at_ms)
);
CREATE INDEX IF NOT EXISTS hub_thermostat_points_retention ON hub_thermostat_points(at_ms);
