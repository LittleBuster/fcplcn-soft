ALTER TABLE hub_cloud_notification_outbox ADD COLUMN IF NOT EXISTS jpeg bytea
  CHECK (jpeg IS NULL OR octet_length(jpeg) BETWEEN 5 AND 737280);
CREATE INDEX IF NOT EXISTS hub_outbox_photos ON hub_cloud_notification_outbox
  (observed_at DESC, event_id DESC) WHERE jpeg IS NOT NULL;
