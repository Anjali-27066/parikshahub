ALTER TABLE auth_users
  ADD COLUMN candidate_id TEXT REFERENCES applicants(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX auth_users_candidate_id_unique_idx
  ON auth_users (candidate_id)
  WHERE candidate_id IS NOT NULL;

ALTER TABLE auth_users
  ADD CONSTRAINT auth_users_candidate_role_check
  CHECK (role = 'candidate' OR candidate_id IS NULL);
