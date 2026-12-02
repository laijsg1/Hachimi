import type { DatabaseSync } from 'node:sqlite'

export const sessionCacheV4Version = 22

export function sessionCacheV4Schema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE usage_attempts_v22 (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK (role IN ('router','worker','micro')),
      origin TEXT NOT NULL CHECK (
        (role='router' AND origin IN ('router_coord','router_compact')) OR
        (role='worker' AND origin IN ('primary_worker','legacy_turn')) OR
        (role='micro' AND origin IN (
          'router_intent','routing_classify','broker_tool_select',
          'memory_triage','memory_extract','thread_title',
          'heartbeat_scan','heartbeat_evaluate',
          'ambient_triage','ambient_extract','ambient_compare'
        ))
      ),
      turn_id TEXT REFERENCES turns(id) ON DELETE SET NULL,
      product_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      turn_generation INTEGER CHECK (turn_generation > 0),
      worker_attempt_no INTEGER CHECK (worker_attempt_no > 0),
      process_id TEXT NOT NULL,
      process_generation INTEGER NOT NULL CHECK (process_generation > 0),
      acp_session_id TEXT NOT NULL,
      provider_version TEXT,
      negotiated_model TEXT,
      started_at_ms INTEGER NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN (
        'pending','completed','cancelled','failed','interrupted_unknown'
      )),
      capture TEXT NOT NULL CHECK (capture IN (
        'pending','read','partial','missing','unavailable','ambiguous'
      )),
      expected_calls INTEGER CHECK (expected_calls >= 0),
      input_basis TEXT NOT NULL CHECK (input_basis IN ('inclusive','miss_only','unknown')),
      acp_input INTEGER CHECK (acp_input >= 0),
      acp_read INTEGER CHECK (acp_read >= 0),
      acp_output INTEGER CHECK (acp_output >= 0),
      UNIQUE(id,process_id,acp_session_id)
    ) STRICT;

    INSERT INTO usage_attempts_v22 SELECT * FROM usage_attempts;
    DROP TABLE usage_attempts;
    ALTER TABLE usage_attempts_v22 RENAME TO usage_attempts;
    CREATE INDEX usage_attempt_window ON usage_attempts(started_at_ms,role);
    CREATE INDEX usage_attempt_role ON usage_attempts(role,started_at_ms);

    ALTER TABLE session_bindings ADD COLUMN purged_at_ms INTEGER CHECK(purged_at_ms>=0);

    CREATE TABLE steer_queue_v22 (
      id TEXT PRIMARY KEY,
      target_turn_id TEXT NOT NULL REFERENCES turns(id),
      expected_generation INTEGER NOT NULL,
      instruction TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'steer' CHECK (kind IN ('steer', 'append')),
      status TEXT NOT NULL CHECK (status IN ('pending','dispatching','consumed','cancelled','needs_review')),
      successor_turn_id TEXT REFERENCES turns(id),
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    ) STRICT;

    INSERT INTO steer_queue_v22 (id, target_turn_id, expected_generation, instruction, kind, status, successor_turn_id, created_at_ms, updated_at_ms)
    SELECT id, target_turn_id, expected_generation, instruction, kind, status, successor_turn_id, created_at_ms, updated_at_ms
    FROM steer_queue;
    DROP TABLE steer_queue;
    ALTER TABLE steer_queue_v22 RENAME TO steer_queue;
    CREATE INDEX IF NOT EXISTS steer_queue_target ON steer_queue(target_turn_id, expected_generation, status, created_at_ms);

    PRAGMA user_version = ${sessionCacheV4Version};
  `)
}
