ALTER TABLE answer_sheets
  ADD COLUMN ocr_status TEXT NOT NULL DEFAULT 'pending',
  ADD COLUMN ocr_text TEXT,
  ADD COLUMN ocr_error TEXT,
  ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD CONSTRAINT answer_sheets_ocr_status_check
    CHECK (ocr_status IN ('pending', 'queued', 'processing', 'manual_review', 'failed'));
