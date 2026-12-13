CREATE TABLE IF NOT EXISTS api_keys (
  key_hash TEXT PRIMARY KEY,
  caller_scope TEXT NOT NULL,
  credits_remaining INTEGER NOT NULL CHECK (credits_remaining >= 0),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1))
);
CREATE TABLE IF NOT EXISTS free_quota (
  caller_fingerprint TEXT NOT NULL,
  quota_date TEXT NOT NULL,
  used_count INTEGER NOT NULL CHECK (used_count >= 0),
  PRIMARY KEY (caller_fingerprint, quota_date)
);
CREATE TABLE IF NOT EXISTS usage_events (
  id TEXT PRIMARY KEY,
  actor_digest TEXT,
  auth_mode TEXT,
  transport TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  billable INTEGER NOT NULL CHECK (billable IN (0,1)),
  credits_charged INTEGER NOT NULL CHECK (credits_charged IN (0,1)),
  error_code TEXT,
  elapsed_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_created ON usage_events(created_at);
