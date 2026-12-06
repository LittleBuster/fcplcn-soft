ALTER TABLE cloud_users ADD COLUMN IF NOT EXISTS is_admin boolean NOT NULL DEFAULT false;
ALTER TABLE cloud_users ADD COLUMN IF NOT EXISTS notifications_enabled boolean NOT NULL DEFAULT true;
CREATE INDEX IF NOT EXISTS cloud_members_user_home ON cloud_members(user_id,home_id);

-- default_admin is a first-login marker, so a renamed or already used installation
-- falls back to the original account in the deterministic creation order.
UPDATE cloud_users
SET is_admin=true
WHERE id=(
  SELECT id FROM cloud_users
  ORDER BY default_admin DESC,created_at,id
  LIMIT 1
)
AND NOT EXISTS (SELECT 1 FROM cloud_users WHERE is_admin);
