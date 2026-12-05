import type { DatabaseSync } from 'node:sqlite'

export const subsessionSupervisorVersion = 26

export function supervisorSchemaAvailable(db: DatabaseSync) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= subsessionSupervisorVersion
}

export function subsessionSupervisorSchema(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE task_threads
      ADD COLUMN consecutive_auto_replies INTEGER NOT NULL DEFAULT 0;

    CREATE TABLE task_thread_supervisor_jobs (
      source_turn_id TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
      primary_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      thread_session_id TEXT NOT NULL REFERENCES task_threads(session_id) ON DELETE CASCADE,
      source_status TEXT NOT NULL CHECK (source_status IN ('completed','failed','interrupted_unknown')),
      status TEXT NOT NULL CHECK (status IN ('pending','running','silent','suppressed','auto_replied','notified_user')),
      source_reason TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      completed_at_ms INTEGER
    );

    CREATE INDEX idx_supervisor_jobs_pending
      ON task_thread_supervisor_jobs(status, created_at_ms);

    CREATE INDEX idx_supervisor_jobs_thread
      ON task_thread_supervisor_jobs(thread_session_id, created_at_ms DESC);

    CREATE TABLE task_thread_checkins (
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      primary_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      thread_session_id TEXT NOT NULL REFERENCES task_threads(session_id) ON DELETE CASCADE,
      source_turn_id TEXT NOT NULL UNIQUE REFERENCES task_thread_supervisor_jobs(source_turn_id) ON DELETE CASCADE,
      category TEXT NOT NULL CHECK (category IN ('question','decision','blocker','milestone')),
      summary TEXT NOT NULL,
      resolved_at_ms INTEGER,
      resolved_reason TEXT CHECK (
        resolved_reason IS NULL OR resolved_reason IN ('viewed','replied','auto_replied','superseded','cancelled')
      ),
      created_at_ms INTEGER NOT NULL
    );

    CREATE INDEX idx_thread_checkins_open
      ON task_thread_checkins(thread_session_id, resolved_at_ms, created_at_ms DESC);

    CREATE INDEX idx_thread_checkins_primary
      ON task_thread_checkins(primary_session_id, created_at_ms DESC);

    CREATE TABLE task_thread_auto_replies (
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES task_threads(session_id) ON DELETE CASCADE,
      source_turn_id TEXT NOT NULL UNIQUE REFERENCES task_thread_supervisor_jobs(source_turn_id) ON DELETE CASCADE,
      target_turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
      reason TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    );

    CREATE INDEX idx_thread_auto_replies_session
      ON task_thread_auto_replies(session_id, created_at_ms DESC);

    CREATE TABLE usage_attempts_v26 (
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

    INSERT INTO usage_attempts_v26 SELECT * FROM usage_attempts;
    DROP TABLE usage_attempts;
    ALTER TABLE usage_attempts_v26 RENAME TO usage_attempts;
    CREATE INDEX usage_attempt_window ON usage_attempts(started_at_ms,role);
    CREATE INDEX usage_attempt_role ON usage_attempts(role,started_at_ms);

    PRAGMA user_version = ${subsessionSupervisorVersion};
  `)
}
