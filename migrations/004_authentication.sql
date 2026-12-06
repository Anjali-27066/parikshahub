CREATE TABLE IF NOT EXISTS auth_users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('candidate', 'administrator', 'controller', 'finance', 'departments', 'scanning')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS auth_users_username_lower_idx
  ON auth_users (LOWER(username));

CREATE TABLE IF NOT EXISTS auth_settings (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  token_secret TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
