CREATE TABLE IF NOT EXISTS cloud_telegram_deliveries (
  notification_id uuid NOT NULL,
  home_id uuid NOT NULL,
  chat_id text NOT NULL CHECK (chat_id ~ '^[1-9][0-9]{0,15}$'),
  token_hash text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  queue_position bigint GENERATED ALWAYS AS IDENTITY,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'delivered', 'failed', 'canceled')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  lease uuid,
  PRIMARY KEY (notification_id, chat_id),
  FOREIGN KEY (notification_id, home_id) REFERENCES cloud_notifications(id, home_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS cloud_telegram_deliveries_recipient
  ON cloud_telegram_deliveries (home_id, token_hash, chat_id, queue_position) WHERE state = 'pending';
