ALTER TABLE sponsorship_submissions ADD COLUMN registration_json TEXT
  CHECK (registration_json IS NULL OR json_valid(registration_json));

CREATE TABLE sponsorship_profiles (
  id TEXT PRIMARY KEY NOT NULL,
  label TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('dog', 'pack', 'family')),
  target_cents INTEGER NOT NULL CHECK (target_cents > 0),
  accepts_sponsors INTEGER NOT NULL CHECK (accepts_sponsors IN (0, 1)),
  availability TEXT NOT NULL CHECK (availability IN ('target', 'open'))
);

CREATE TABLE sponsorship_records (
  reference TEXT PRIMARY KEY NOT NULL REFERENCES sponsorship_submissions(reference),
  profile_id TEXT NOT NULL REFERENCES sponsorship_profiles(id),
  monthly_cents INTEGER NOT NULL CHECK (monthly_cents >= 1000),
  kind TEXT NOT NULL CHECK (kind IN ('ongoing', 'gift')),
  starts_on TEXT NOT NULL,
  ends_on TEXT CHECK (ends_on IS NULL OR ends_on > starts_on),
  gift_months INTEGER CHECK (gift_months BETWEEN 1 AND 120),
  confirmed_on TEXT NOT NULL,
  cancelled_on TEXT,
  certificate_issued_on TEXT,
  publish_name INTEGER NOT NULL CHECK (publish_name IN (0, 1)),
  updated_by TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  CHECK ((kind = 'gift' AND gift_months IS NOT NULL AND ends_on IS NOT NULL)
      OR (kind = 'ongoing' AND gift_months IS NULL))
);

CREATE INDEX sponsorship_records_profile ON sponsorship_records(profile_id);
CREATE INDEX sponsorship_submissions_admin ON sponsorship_submissions(created_at DESC, reference DESC);
