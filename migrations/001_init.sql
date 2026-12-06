CREATE TABLE IF NOT EXISTS applicants (
  id TEXT PRIMARY KEY,
  application_time TIMESTAMPTZ NOT NULL,
  district_preferences JSONB NOT NULL,
  accessibility TEXT,
  photo_key TEXT
);

CREATE TABLE IF NOT EXISTS payment_ledger (
  applicant_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  gateway_event_id TEXT UNIQUE,
  trace_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS allocations (
  applicant_id TEXT PRIMARY KEY,
  centre_id TEXT NOT NULL,
  shift_id TEXT NOT NULL,
  allocation_version TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS uploaded_batches (
  batch_id TEXT PRIMARY KEY,
  hub_id TEXT NOT NULL,
  object_key TEXT NOT NULL,
  trace_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS answer_keys (
  version INTEGER PRIMARY KEY,
  answers JSONB NOT NULL,
  dropped JSONB NOT NULL,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sheet_scores (
  sheet_id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL,
  raw_mark NUMERIC NOT NULL,
  normalised_mark NUMERIC NOT NULL,
  answer_key_version INTEGER NOT NULL,
  normalisation_version INTEGER NOT NULL,
  object_key TEXT NOT NULL,
  trace_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS published_results (
  revision INTEGER PRIMARY KEY,
  published_at TIMESTAMPTZ,
  announced_at TIMESTAMPTZ NOT NULL,
  reason TEXT,
  payload JSONB NOT NULL
);
