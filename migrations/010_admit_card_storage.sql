ALTER TABLE admit_card_generations
  ADD COLUMN IF NOT EXISTS object_key TEXT,
  ADD COLUMN IF NOT EXISTS card_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS invalidated_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS admit_card_generations_download_idx
  ON admit_card_generations (candidate_id, status, card_version DESC);
