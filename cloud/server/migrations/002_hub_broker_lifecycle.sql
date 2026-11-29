ALTER TABLE cloud_hubs ADD COLUMN IF NOT EXISTS broker_state text;
ALTER TABLE cloud_hubs ADD COLUMN IF NOT EXISTS broker_cleanup_attempt_at timestamptz;

UPDATE cloud_hubs SET broker_state=CASE WHEN revoked_at IS NULL THEN 'active' ELSE 'revoking' END
WHERE broker_state IS NULL;

ALTER TABLE cloud_hubs ALTER COLUMN broker_state SET NOT NULL;
ALTER TABLE cloud_hubs ALTER COLUMN broker_state SET DEFAULT 'active';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid='cloud_hubs'::regclass AND conname='cloud_hubs_broker_state_check'
  ) THEN
    ALTER TABLE cloud_hubs ADD CONSTRAINT cloud_hubs_broker_state_check
    CHECK (broker_state IN ('provisioning','active','revoking','revoked'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS cloud_pending_broker_cleanup ON cloud_hubs(broker_cleanup_attempt_at, revoked_at)
WHERE broker_state='revoking';
