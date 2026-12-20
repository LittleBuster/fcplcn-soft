CREATE TABLE IF NOT EXISTS cloud_system_metrics (
  at_ms BIGINT PRIMARY KEY CHECK (at_ms BETWEEN 0 AND 8640000000000000),
  cpu_percent REAL CHECK (cpu_percent BETWEEN 0 AND 100),
  memory_percent REAL NOT NULL CHECK (memory_percent BETWEEN 0 AND 100),
  disk_percent REAL NOT NULL CHECK (disk_percent BETWEEN 0 AND 100),
  read_bps DOUBLE PRECISION CHECK (read_bps >= 0 AND read_bps < 'Infinity'),
  write_bps DOUBLE PRECISION CHECK (write_bps >= 0 AND write_bps < 'Infinity')
);
