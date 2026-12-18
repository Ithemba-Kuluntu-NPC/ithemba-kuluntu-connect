CREATE TABLE IF NOT EXISTS sponsorship_submissions (
  submission_id TEXT PRIMARY KEY NOT NULL,
  reference TEXT UNIQUE NOT NULL,
  fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'accepted')),
  created_at INTEGER NOT NULL
);
