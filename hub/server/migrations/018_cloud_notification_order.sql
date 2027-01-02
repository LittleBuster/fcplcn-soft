-- Wall time can move backwards. Only older rows lack a journal position.
-- Leave them ahead of new entries in their previous deterministic order.
ALTER TABLE hub_cloud_notification_outbox ADD COLUMN IF NOT EXISTS queue_position bigint;
CREATE SEQUENCE IF NOT EXISTS hub_cloud_notification_position AS bigint
  OWNED BY hub_cloud_notification_outbox.queue_position;
ALTER TABLE hub_cloud_notification_outbox ALTER COLUMN queue_position
  SET DEFAULT nextval('hub_cloud_notification_position');
CREATE INDEX IF NOT EXISTS hub_outbox_delivery_order ON hub_cloud_notification_outbox
  (hub_id, installation_id, cloud_origin, ((metadata->>'kind') IS NOT DISTINCT FROM 'offline'),
   queue_position NULLS FIRST, observed_at, event_id);
