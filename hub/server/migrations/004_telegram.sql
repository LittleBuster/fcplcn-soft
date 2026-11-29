CREATE TABLE IF NOT EXISTS hub_telegram_settings (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 4294967295),
  enabled boolean NOT NULL,
  token text CHECK (NOT enabled OR token IS NOT NULL),
  last_contact jsonb,
  token_hash text NOT NULL,
  update_id bigint NOT NULL CHECK (update_id BETWEEN 0 AND 9007199254740991),
  change_id uuid NOT NULL
);
CREATE TABLE IF NOT EXISTS hub_telegram_users (
  chat_id text PRIMARY KEY CHECK (chat_id ~ '^[1-9][0-9]{0,15}$'),
  settings_id smallint NOT NULL DEFAULT 1 REFERENCES hub_telegram_settings (id),
  position smallint NOT NULL CHECK (position BETWEEN 0 AND 63),
  label text NOT NULL CHECK (octet_length(label) <= 96),
  name text NOT NULL CHECK (octet_length(name) <= 96),
  username text NOT NULL,
  last_seen_at text
);
