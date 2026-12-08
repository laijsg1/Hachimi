import type { DatabaseSync } from 'node:sqlite'

export const ambientAlertsVersion = 31

export function ambientAlertsSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE ambient_alerts (
      source_grant_id TEXT NOT NULL REFERENCES ambient_source_grants(id) ON DELETE CASCADE,
      source_object_id TEXT NOT NULL,
      source_object_version TEXT NOT NULL,
      grant_generation INTEGER NOT NULL,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      created_at_ms INTEGER NOT NULL,
      PRIMARY KEY (source_grant_id, source_object_id, source_object_version)
    ) STRICT;

    CREATE INDEX ambient_alerts_cooldown
      ON ambient_alerts(source_grant_id, source_object_id, created_at_ms DESC);

    CREATE INDEX ambient_alerts_message
      ON ambient_alerts(message_id);

    CREATE TABLE usage_attempts_v31 (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK (role IN ('router','worker','micro')),
      origin TEXT NOT NULL CHECK (
        (role='router' AND origin IN ('router_coord','router_compact')) OR
        (role='worker' AND origin IN ('primary_worker','legacy_turn')) OR
        (role='micro' AND origin IN (
          'router_intent','routing_classify','broker_tool_select',
          'memory_triage','memory_extract','thread_title',
          'subsession_triage','subsession_reply',
          'heartbeat_scan','heartbeat_evaluate',
          'ambient_triage','ambient_extract','ambient_compare',
          'ambient_alert_triage','ambient_alert_judge'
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

    INSERT INTO usage_attempts_v31 SELECT * FROM usage_attempts;
    DROP TABLE usage_attempts;
    ALTER TABLE usage_attempts_v31 RENAME TO usage_attempts;
    CREATE INDEX usage_attempt_window ON usage_attempts(started_at_ms,role);
    CREATE INDEX usage_attempt_role ON usage_attempts(role,started_at_ms);

    PRAGMA user_version = ${ambientAlertsVersion};
  `)
}
