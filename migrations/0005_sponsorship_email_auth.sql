CREATE TABLE IF NOT EXISTS sponsorship_auth_codes (
  id_hash TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts_left INTEGER NOT NULL CHECK (attempts_left BETWEEN 0 AND 5)
);
CREATE INDEX IF NOT EXISTS sponsorship_auth_codes_expiry ON sponsorship_auth_codes(expires_at);

CREATE TABLE IF NOT EXISTS sponsorship_auth_sessions (
  token_hash TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sponsorship_auth_sessions_expiry ON sponsorship_auth_sessions(expires_at);

CREATE TABLE IF NOT EXISTS sponsorship_auth_limits (
  bucket_hash TEXT PRIMARY KEY NOT NULL,
  expires_at INTEGER NOT NULL,
  hits INTEGER NOT NULL CHECK (hits > 0)
);
CREATE INDEX IF NOT EXISTS sponsorship_auth_limits_expiry ON sponsorship_auth_limits(expires_at);
