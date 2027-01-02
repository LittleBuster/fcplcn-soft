-- Keep queue receipts independent of alarm and delivery retention.
CREATE TABLE IF NOT EXISTS hub_alarm_receipts (
  id text PRIMARY KEY,
  observed_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS hub_alarm_receipts_retention ON hub_alarm_receipts (observed_at);
