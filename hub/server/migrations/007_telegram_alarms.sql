CREATE TABLE IF NOT EXISTS hub_telegram_alarms (
  id uuid PRIMARY KEY,
  source text NOT NULL,
  alarm_key text NOT NULL,
  observed_at timestamptz NOT NULL,
  resolved_at timestamptz,
  message text NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS hub_telegram_alarms_active
  ON hub_telegram_alarms (source, alarm_key) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS hub_telegram_alarms_retention ON hub_telegram_alarms (resolved_at)
  WHERE resolved_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS hub_telegram_alarm_deliveries (
  event_id uuid NOT NULL REFERENCES hub_telegram_alarms(id) ON DELETE CASCADE,
  chat_id text NOT NULL CHECK (chat_id ~ '^[1-9][0-9]{0,15}$'),
  token_hash text NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'delivered', 'failed', 'canceled')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL,
  finished_at timestamptz,
  lease uuid,
  PRIMARY KEY (event_id, chat_id)
);
CREATE INDEX IF NOT EXISTS hub_telegram_alarm_deliveries_due
  ON hub_telegram_alarm_deliveries (token_hash, next_attempt_at) WHERE state = 'pending';
