CREATE TABLE IF NOT EXISTS installations (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  last_seen_at_ms INTEGER NOT NULL,
  disabled_at_ms INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_installations_token_hash ON installations(token_hash);

CREATE TABLE IF NOT EXISTS usage_daily (
  installation_id TEXT NOT NULL,
  day_utc TEXT NOT NULL,
  used_seconds INTEGER NOT NULL DEFAULT 0,
  reserved_seconds INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (installation_id, day_utc)
);

CREATE TABLE IF NOT EXISTS usage_global_daily (
  day_utc TEXT PRIMARY KEY,
  used_seconds INTEGER NOT NULL DEFAULT 0,
  reserved_seconds INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS usage_monthly (
  month_utc TEXT NOT NULL,
  provider TEXT NOT NULL,
  used_cents INTEGER NOT NULL DEFAULT 0,
  reserved_cents INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (month_utc, provider)
);

CREATE TABLE IF NOT EXISTS active_leases (
  installation_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
