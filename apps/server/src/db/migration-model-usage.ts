import type { DatabaseSync } from 'node:sqlite'

export const modelUsageVersion = 18

export function modelUsageSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE usage_attempts (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK (role IN ('router','worker','micro')),
      origin TEXT NOT NULL CHECK (
        (role='router' AND origin='router_coord') OR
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

    CREATE TABLE usage_calls (
      id INTEGER PRIMARY KEY,
      attempt_id TEXT NOT NULL,
      process_id TEXT NOT NULL,
      acp_session_id TEXT NOT NULL,
      gen_rowid INTEGER,
      acp_call_key TEXT,
      evidence TEXT NOT NULL CHECK (evidence IN ('gen','acp','both')),
      model TEXT,
      input_total INTEGER CHECK (input_total >= 0),
      input_miss INTEGER CHECK (input_miss >= 0),
      cache_read INTEGER CHECK (cache_read >= 0),
      output_tokens INTEGER CHECK (output_tokens >= 0),
      pair_status TEXT NOT NULL CHECK (pair_status IN ('known','unknown','conflict')),
      FOREIGN KEY(attempt_id,process_id,acp_session_id)
        REFERENCES usage_attempts(id,process_id,acp_session_id) ON DELETE CASCADE,
      CHECK ((evidence='acp' AND gen_rowid IS NULL AND acp_call_key IS NOT NULL)
          OR (evidence IN ('gen','both') AND gen_rowid IS NOT NULL)),
      CHECK (input_total IS NULL OR cache_read IS NULL OR cache_read <= input_total),
      CHECK (input_total IS NULL OR input_miss IS NULL OR cache_read IS NULL
          OR input_total=input_miss+cache_read),
      CHECK (pair_status <> 'known' OR (input_total IS NOT NULL AND cache_read IS NOT NULL))
    ) STRICT;

    CREATE UNIQUE INDEX usage_gen_key
      ON usage_calls(process_id,acp_session_id,gen_rowid)
      WHERE gen_rowid IS NOT NULL;
    CREATE UNIQUE INDEX usage_acp_key
      ON usage_calls(attempt_id,acp_call_key)
      WHERE acp_call_key IS NOT NULL;
    CREATE INDEX usage_attempt_window ON usage_attempts(started_at_ms,role);
    CREATE INDEX usage_attempt_role ON usage_attempts(role,started_at_ms);
    CREATE INDEX usage_call_attempt_model ON usage_calls(attempt_id,model);
    PRAGMA user_version = ${modelUsageVersion};
  `)
}
