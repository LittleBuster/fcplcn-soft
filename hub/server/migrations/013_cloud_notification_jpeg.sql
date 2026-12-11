ALTER TABLE hub_cloud_notification_outbox ADD COLUMN IF NOT EXISTS jpeg bytea
  CHECK (jpeg IS NULL OR octet_length(jpeg) BETWEEN 5 AND 737280);
