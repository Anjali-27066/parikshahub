CREATE TABLE IF NOT EXISTS sheet_score_history (
  id BIGSERIAL PRIMARY KEY,
  sheet_id TEXT NOT NULL REFERENCES answer_sheets(sheet_id) ON DELETE CASCADE,
  candidate_id TEXT NOT NULL,
  raw_mark NUMERIC NOT NULL,
  normalised_mark NUMERIC NOT NULL,
  answer_key_version INTEGER NOT NULL,
  normalisation_version INTEGER NOT NULL,
  object_key TEXT,
  trace_id TEXT,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS sheet_score_history_sheet_idx
  ON sheet_score_history(sheet_id, recorded_at DESC);

CREATE OR REPLACE FUNCTION record_sheet_score_history()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO sheet_score_history (
    sheet_id,
    candidate_id,
    raw_mark,
    normalised_mark,
    answer_key_version,
    normalisation_version,
    object_key,
    trace_id
  )
  VALUES (
    NEW.sheet_id,
    NEW.candidate_id,
    NEW.raw_mark,
    NEW.normalised_mark,
    NEW.answer_key_version,
    NEW.normalisation_version,
    NEW.object_key,
    NEW.trace_id
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS sheet_score_history_trigger ON sheet_scores;
CREATE TRIGGER sheet_score_history_trigger
AFTER INSERT OR UPDATE ON sheet_scores
FOR EACH ROW
EXECUTE FUNCTION record_sheet_score_history();
