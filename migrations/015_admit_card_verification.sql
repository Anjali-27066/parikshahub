ALTER TABLE admit_card_generations
  ADD COLUMN IF NOT EXISTS verification_token TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS admit_card_generations_verification_token_idx
  ON admit_card_generations (verification_token)
  WHERE verification_token IS NOT NULL;
