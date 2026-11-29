CREATE TABLE IF NOT EXISTS hub_meteo_hourly (
  device_id TEXT NOT NULL,
  sensor_id TEXT NOT NULL,
  hour BIGINT NOT NULL,
  last_minute BIGINT NOT NULL,
  boot_id TEXT NOT NULL,
  sample_uptime BIGINT NOT NULL,
  temperature_sum DOUBLE PRECISION NOT NULL,
  temperature_count INTEGER NOT NULL CHECK (temperature_count > 0),
  humidity_sum DOUBLE PRECISION NOT NULL,
  humidity_count INTEGER NOT NULL CHECK (humidity_count BETWEEN 0 AND temperature_count),
  PRIMARY KEY (device_id, sensor_id, hour)
);
CREATE INDEX IF NOT EXISTS hub_meteo_hourly_retention ON hub_meteo_hourly(hour);
CREATE TABLE IF NOT EXISTS hub_meteo_migrations (
  name TEXT PRIMARY KEY,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
