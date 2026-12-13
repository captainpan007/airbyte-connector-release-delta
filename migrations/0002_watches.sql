CREATE TABLE IF NOT EXISTS release_watches (
  actor_digest TEXT NOT NULL,
  watch_key TEXT NOT NULL,
  connector TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  current_version TEXT NOT NULL,
  last_state TEXT NOT NULL CHECK(last_state IN ('baseline','changed','unchanged')),
  observed_at TEXT NOT NULL,
  request_id TEXT NOT NULL,
  PRIMARY KEY(actor_digest,watch_key)
);
