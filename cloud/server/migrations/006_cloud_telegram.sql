CREATE TABLE IF NOT EXISTS cloud_telegram_settings (
  home_id uuid PRIMARY KEY REFERENCES cloud_homes(id) ON DELETE CASCADE,
  state jsonb NOT NULL,
  bot_id text UNIQUE,
  change_id uuid NOT NULL
);

CREATE TABLE IF NOT EXISTS cloud_telegram_imports (
  home_id uuid NOT NULL REFERENCES cloud_homes(id) ON DELETE CASCADE,
  hub_id uuid NOT NULL REFERENCES cloud_hubs(id) ON DELETE CASCADE,
  imported_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (home_id, hub_id)
);
