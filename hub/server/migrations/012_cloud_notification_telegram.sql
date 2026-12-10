ALTER TABLE hub_cloud_notification_outbox ADD COLUMN IF NOT EXISTS telegram boolean NOT NULL DEFAULT false;
