CREATE TABLE IF NOT EXISTS hub_heating_series (
  device_id TEXT PRIMARY KEY,
  device_name TEXT NOT NULL,
  seen_ms BIGINT NOT NULL,
  circuits JSONB NOT NULL CHECK (jsonb_typeof(circuits) = 'array')
);
CREATE INDEX IF NOT EXISTS hub_heating_series_retention ON hub_heating_series(seen_ms);

CREATE TABLE IF NOT EXISTS hub_heating_intervals (
  device_id TEXT NOT NULL,
  start_ms BIGINT NOT NULL,
  end_ms BIGINT NOT NULL CHECK (end_ms >= start_ms),
  boiler_on BOOLEAN,
  pump_on BOOLEAN,
  alarm_on BOOLEAN,
  temperature_keys TEXT[] NOT NULL,
  PRIMARY KEY (device_id, start_ms)
);
CREATE INDEX IF NOT EXISTS hub_heating_intervals_retention ON hub_heating_intervals(end_ms);

CREATE TABLE IF NOT EXISTS hub_heating_points (
  device_id TEXT NOT NULL,
  at_ms BIGINT NOT NULL,
  boiler_supply_c DOUBLE PRECISION,
  boiler_return_c DOUBLE PRECISION,
  pump_supply_c DOUBLE PRECISION,
  pump_return_c DOUBLE PRECISION,
  floor JSONB NOT NULL CHECK (jsonb_typeof(floor) = 'array'),
  PRIMARY KEY (device_id, at_ms)
);
CREATE INDEX IF NOT EXISTS hub_heating_points_retention ON hub_heating_points(at_ms);
