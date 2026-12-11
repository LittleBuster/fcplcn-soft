ALTER TABLE cloud_notifications
  ADD COLUMN IF NOT EXISTS jpeg BYTEA CHECK (octet_length(jpeg) BETWEEN 4 AND 737280);
