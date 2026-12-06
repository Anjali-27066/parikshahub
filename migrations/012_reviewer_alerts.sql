
CREATE TABLE IF NOT EXISTS reviewer_alerts (
  id TEXT PRIMARY KEY,
  sheet_id TEXT NOT NULL REFERENCES answer_sheets(sheet_id),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'acknowledged')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  acknowledged_at TIMESTAMPTZ,
  UNIQUE (sheet_id)
);

CREATE INDEX IF NOT EXISTS reviewer_alerts_pending_idx
  ON reviewer_alerts (created_at)
  WHERE status = 'pending';
