
ALTER TABLE answer_sheets
  DROP CONSTRAINT answer_sheets_ocr_status_check;

ALTER TABLE answer_sheets
  ADD CONSTRAINT answer_sheets_ocr_status_check
  CHECK (
    ocr_status IN (
      'pending',
      'queued',
      'processing',
      'completed',
      'manual_review',
      'failed'
    )
  );
