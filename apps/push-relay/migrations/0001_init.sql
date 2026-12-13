CREATE TABLE IF NOT EXISTS installations (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  last_seen_at_ms INTEGER NOT NULL,
  disabled_at_ms INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_installations_token_hash ON installations(token_hash);

CREATE TABLE IF NOT EXISTS push_usage_daily (
  installation_id TEXT NOT NULL,
  day_utc TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (installation_id, day_utc)
);

CREATE TABLE IF NOT EXISTS push_usage_global_daily (
  day_utc TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0
);
