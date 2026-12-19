ALTER TABLE cloud_homes
  ADD COLUMN IF NOT EXISTS illustration text NOT NULL DEFAULT 'house'
  CHECK (illustration IN ('house','dacha','office','garage','apartment','cabin','village','greenhouse','sauna'));
