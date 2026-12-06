CREATE TABLE IF NOT EXISTS hub_cloud_notification_outbox (
  event_id uuid PRIMARY KEY,
  hub_id text NOT NULL,
  installation_id text NOT NULL,
  cloud_origin text NOT NULL,
  observed_at timestamptz NOT NULL,
  message text NOT NULL CHECK (char_length(message) BETWEEN 1 AND 4096)
);
CREATE INDEX IF NOT EXISTS hub_cloud_notification_outbox_pair
  ON hub_cloud_notification_outbox (hub_id, installation_id, cloud_origin, observed_at, event_id);
CREATE INDEX IF NOT EXISTS hub_cloud_notification_outbox_expiry
  ON hub_cloud_notification_outbox (observed_at);
