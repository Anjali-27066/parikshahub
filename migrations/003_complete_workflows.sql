ALTER TABLE applicants ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE applicants ADD COLUMN IF NOT EXISTS date_of_birth DATE;
ALTER TABLE applicants ADD COLUMN IF NOT EXISTS contact JSONB;
ALTER TABLE applicants ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'draft';
ALTER TABLE applicants ADD COLUMN IF NOT EXISTS fee_waived BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE applicants ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS applications (
  id TEXT PRIMARY KEY,
  applicant_id TEXT NOT NULL REFERENCES applicants(id),
  district_preferences JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'submitted',
  fee_status TEXT NOT NULL DEFAULT 'pending',
  fee_waived BOOLEAN NOT NULL DEFAULT FALSE,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS answer_key_objections (
  id TEXT PRIMARY KEY,
  applicant_id TEXT NOT NULL,
  answer_key_version INTEGER NOT NULL,
  question_id TEXT NOT NULL,
  proposed_answers JSONB NOT NULL,
  justification TEXT,
  status TEXT NOT NULL DEFAULT 'submitted',
  decision TEXT,
  refund_amount NUMERIC,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS notification_deliveries (
  id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  template TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  delivery_status TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (candidate_id, channel, template)
);

CREATE TABLE IF NOT EXISTS department_deliveries (
  id TEXT PRIMARY KEY,
  department_id TEXT NOT NULL,
  candidate_ids JSONB NOT NULL,
  revision INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  trace_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS merit_lists (
  revision INTEGER NOT NULL,
  rank INTEGER NOT NULL,
  candidate_id TEXT NOT NULL,
  normalised_mark NUMERIC NOT NULL,
  wrong_answers INTEGER NOT NULL,
  date_of_birth DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (revision, candidate_id)
);
