-- Old rows have no recorded batch order. Keep their timestamp and UUID ordering.
ALTER TABLE cloud_notifications ADD COLUMN IF NOT EXISTS batch_position integer NOT NULL DEFAULT 0;
