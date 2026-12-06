CREATE TABLE admit_card_generations (
  run_id TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'completed', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (run_id, candidate_id)
);

CREATE INDEX admit_card_generations_candidate_id_idx
  ON admit_card_generations (candidate_id, status);
