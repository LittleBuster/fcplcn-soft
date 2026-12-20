ALTER TABLE hub_cloud_notification_outbox ADD COLUMN IF NOT EXISTS metadata jsonb;
CREATE INDEX IF NOT EXISTS hub_outbox_priority ON hub_cloud_notification_outbox
  (hub_id, installation_id, cloud_origin, ((metadata->>'kind') IS NOT DISTINCT FROM 'offline'), observed_at, event_id);
