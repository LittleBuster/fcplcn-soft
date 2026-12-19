CREATE INDEX IF NOT EXISTS cloud_audit_retention ON cloud_audit (created_at);
CREATE INDEX IF NOT EXISTS cloud_notifications_observed ON cloud_notifications (observed_at);
CREATE INDEX IF NOT EXISTS cloud_notification_photos ON cloud_notifications
  (received_at DESC, id DESC) WHERE jpeg IS NOT NULL;
CREATE INDEX IF NOT EXISTS cloud_pair_codes_expiry ON cloud_pair_codes (expires_at);
CREATE INDEX IF NOT EXISTS cloud_invites_expiry ON cloud_invites (expires_at);
