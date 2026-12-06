CREATE TABLE IF NOT EXISTS answer_sheet_reviews (
  sheet_id TEXT PRIMARY KEY REFERENCES answer_sheets(sheet_id),
  reviewer_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  corrected_text TEXT,
  notes TEXT,
  reviewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS answer_sheets_manual_review_queue_idx
  ON answer_sheets (created_at)
  WHERE status = 'manual_review' OR ocr_status = 'manual_review';
