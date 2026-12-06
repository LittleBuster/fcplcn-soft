CREATE TABLE IF NOT EXISTS cloud_notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  home_id uuid NOT NULL REFERENCES cloud_homes(id) ON DELETE CASCADE,
  hub_id uuid NOT NULL REFERENCES cloud_hubs(id) ON DELETE CASCADE,
  event_id uuid NOT NULL,
  observed_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  message text NOT NULL,
  UNIQUE (hub_id, event_id),
  UNIQUE (id, home_id)
);
CREATE INDEX IF NOT EXISTS cloud_notifications_received ON cloud_notifications (received_at);

CREATE TABLE IF NOT EXISTS cloud_notification_receipts (
  notification_id uuid NOT NULL,
  home_id uuid NOT NULL,
  user_id uuid NOT NULL,
  read_at timestamptz,
  PRIMARY KEY (notification_id, user_id),
  FOREIGN KEY (notification_id, home_id) REFERENCES cloud_notifications(id, home_id) ON DELETE CASCADE,
  FOREIGN KEY (home_id, user_id) REFERENCES cloud_members(home_id, user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS cloud_notification_receipts_user
  ON cloud_notification_receipts (user_id, home_id);
CREATE INDEX IF NOT EXISTS cloud_notification_receipts_membership
  ON cloud_notification_receipts (home_id, user_id);
