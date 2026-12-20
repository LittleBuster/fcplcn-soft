ALTER TABLE cloud_notifications ADD COLUMN IF NOT EXISTS metadata jsonb;
ALTER TABLE cloud_hubs ADD COLUMN IF NOT EXISTS link_lost boolean NOT NULL DEFAULT false;
