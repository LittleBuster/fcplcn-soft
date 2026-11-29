CREATE TABLE IF NOT EXISTS hub_accounts (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  username text NOT NULL,
  salt text NOT NULL CHECK (salt ~ '^[a-f0-9]{32}$'),
  password_hash text NOT NULL CHECK (password_hash ~ '^[a-f0-9]{64}$'),
  session_binding text NOT NULL CHECK (session_binding ~ '^[a-f0-9]{64}$')
);
