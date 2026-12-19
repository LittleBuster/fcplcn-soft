-- Each membership owns its layout. Removing access also removes the member's preferences.
ALTER TABLE cloud_members
  ADD COLUMN IF NOT EXISTS tile_order text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(tile_order) <= 2048),
  ADD COLUMN IF NOT EXISTS tile_revision integer NOT NULL DEFAULT 0
    CHECK (tile_revision >= 0);
