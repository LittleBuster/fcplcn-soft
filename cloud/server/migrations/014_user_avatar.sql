-- The PNG/WebP/JPEG source stays on the client. Only the small JPEG thumbnail is stored.
ALTER TABLE cloud_users
  ADD COLUMN IF NOT EXISTS avatar_version uuid,
  ADD COLUMN IF NOT EXISTS avatar_jpeg bytea
    CHECK (octet_length(avatar_jpeg) BETWEEN 4 AND 49152)
    CHECK ((avatar_jpeg IS NULL) = (avatar_version IS NULL));
