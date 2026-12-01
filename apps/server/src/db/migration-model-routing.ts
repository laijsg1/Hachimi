import type { DatabaseSync } from 'node:sqlite'

export const schemaVersion = 12
const historicalBuckets = [
  'quick_lookup', 'web_research', 'browser_interact', 'code_verify', 'deep_synthesis', 'multimodal_task',
] as const

export function modelRoutingSchema(db: DatabaseSync) {
  const buckets = historicalBuckets.map((bucket) => "'" + bucket + "'").join(', ')
  db.exec(`
    ALTER TABLE turn_inputs ADD COLUMN routing_mode TEXT NOT NULL DEFAULT 'auto' CHECK (routing_mode IN ('auto', 'pinned'));
    ALTER TABLE turn_inputs ADD COLUMN pinned_model TEXT;
    ALTER TABLE turn_inputs ADD COLUMN pinned_thought_level TEXT;
    ALTER TABLE turn_inputs ADD COLUMN task_bucket TEXT CHECK (task_bucket IN (${buckets}));
    ALTER TABLE turn_inputs ADD COLUMN complexity_score REAL CHECK (complexity_score BETWEEN 0 AND 1);

    UPDATE kv_state SET value = json_set(value, '$.routingMode',
      CASE WHEN coalesce(json_extract(value, '$.model'), json_extract(value, '$.thoughtLevel')) IS NOT NULL
        THEN 'pinned' ELSE 'auto' END)
    WHERE key = 'primary.config' AND json_type(value, '$.routingMode') IS NULL;

    UPDATE turn_inputs SET (routing_mode, pinned_model, pinned_thought_level) = (
      SELECT json_extract(value, '$.routingMode'),
        coalesce(json_extract(value, '$.model'), json_extract(value, '$.modelConfig.currentValue')),
        json_extract(value, '$.thoughtLevel') FROM kv_state WHERE key = 'primary.config'
    ) WHERE EXISTS (
      SELECT 1 FROM kv_state WHERE key = 'primary.config' AND json_extract(value, '$.routingMode') = 'pinned'
    ) AND turn_id IN (SELECT id FROM turns WHERE execution_status = 'queued');

    CREATE TABLE model_capabilities (
      provider_version TEXT NOT NULL,
      model_id TEXT NOT NULL,
      thought_options TEXT,
      multimodal INTEGER CHECK (multimodal IN (0, 1)),
      desktop INTEGER CHECK (desktop IN (0, 1)),
      PRIMARY KEY (provider_version, model_id)
    ) STRICT;

    CREATE TABLE model_arm_stats (
      task_bucket TEXT NOT NULL CHECK (task_bucket IN (${buckets})),
      model_id TEXT NOT NULL,
      thought_level TEXT NOT NULL DEFAULT '',
      alpha REAL NOT NULL DEFAULT 2.0 CHECK (alpha > 0),
      beta REAL NOT NULL DEFAULT 1.0 CHECK (beta > 0),
      latency_ema_ms REAL NOT NULL DEFAULT 15000 CHECK (latency_ema_ms >= 0),
      sample_count INTEGER NOT NULL DEFAULT 0 CHECK (sample_count >= 0),
      cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
      consecutive_429 INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (task_bucket, model_id, thought_level)
    ) STRICT;

    CREATE TABLE model_arm_attempts (
      turn_id TEXT NOT NULL REFERENCES turns(id),
      attempt_no INTEGER NOT NULL CHECK (attempt_no > 0),
      task_bucket TEXT NOT NULL CHECK (task_bucket IN (${buckets})),
      model_id TEXT NOT NULL,
      thought_level TEXT NOT NULL,
      routing_mode TEXT NOT NULL CHECK (routing_mode IN ('auto', 'pinned')),
      provider_version TEXT,
      started_at_ms INTEGER NOT NULL,
      PRIMARY KEY (turn_id, attempt_no)
    ) STRICT;

    CREATE TABLE model_arm_feedback (
      turn_id TEXT NOT NULL,
      attempt_no INTEGER NOT NULL,
      signal_kind TEXT NOT NULL CHECK (signal_kind IN ('completed','failed','corrected','downloaded','rate_limited')),
      score_delta REAL NOT NULL,
      sample_no INTEGER NOT NULL,
      recorded_at_ms INTEGER NOT NULL,
      PRIMARY KEY (turn_id, attempt_no, signal_kind),
      FOREIGN KEY (turn_id, attempt_no) REFERENCES model_arm_attempts(turn_id, attempt_no)
    ) STRICT;
    CREATE UNIQUE INDEX model_arm_terminal_feedback ON model_arm_feedback(turn_id, attempt_no)
      WHERE signal_kind IN ('completed','failed','rate_limited');

    PRAGMA user_version = ${schemaVersion};
  `)
}
