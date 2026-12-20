CREATE TABLE IF NOT EXISTS hub_runtime_intervals (
  device_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('lights', 'sockets', 'irrigation', 'tanks')),
  item_id TEXT NOT NULL CHECK (item_id ~ '^[A-Za-z0-9_-]{1,32}$'),
  name TEXT NOT NULL CHECK (length(name) <= 128),
  start_ms BIGINT NOT NULL,
  end_ms BIGINT NOT NULL CHECK (end_ms >= start_ms),
  running BOOLEAN NOT NULL,
  started BOOLEAN NOT NULL CHECK (NOT started OR running),
  PRIMARY KEY (device_id, kind, item_id, start_ms)
);
CREATE INDEX IF NOT EXISTS hub_runtime_retention ON hub_runtime_intervals(end_ms);
