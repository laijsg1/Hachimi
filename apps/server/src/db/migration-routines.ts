import type { DatabaseSync } from 'node:sqlite'

export function routinesSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE routines (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
      name TEXT NOT NULL, prompt TEXT NOT NULL, expression TEXT NOT NULL, time_zone TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, next_run_at_ms INTEGER,
      deleted_at_ms INTEGER, last_run_at_ms INTEGER, last_status TEXT
    ) STRICT;

    CREATE TABLE routine_runs (
      id TEXT PRIMARY KEY, routine_id TEXT NOT NULL REFERENCES routines(id),
      trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('scheduled', 'manual')),
      scheduled_at_ms INTEGER, idempotency_key TEXT, turn_id TEXT REFERENCES turns(id),
      message_id TEXT REFERENCES messages(id),
      status TEXT NOT NULL CHECK (status IN ('queued','running','completed','skipped','cancelled','failed','interrupted','interrupted_unknown')),
      skip_reason TEXT, created_at_ms INTEGER NOT NULL, ended_at_ms INTEGER
    ) STRICT;

    CREATE INDEX routines_due ON routines(next_run_at_ms) WHERE enabled = 1 AND deleted_at_ms IS NULL AND next_run_at_ms IS NOT NULL;
    CREATE INDEX routine_runs_recent ON routine_runs(routine_id, created_at_ms DESC);
    CREATE UNIQUE INDEX routine_runs_scheduled ON routine_runs(routine_id, scheduled_at_ms) WHERE scheduled_at_ms IS NOT NULL;
    CREATE UNIQUE INDEX routine_runs_manual ON routine_runs(routine_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
    CREATE UNIQUE INDEX routine_runs_turn ON routine_runs(turn_id) WHERE turn_id IS NOT NULL;
    CREATE UNIQUE INDEX routine_runs_active ON routine_runs(routine_id) WHERE status IN ('queued', 'running');

    CREATE INDEX turns_priority_queue ON turns(session_id,
      CASE source WHEN 'routine' THEN 1 WHEN 'heartbeat' THEN 2 ELSE 0 END, queued_at_ms)
      WHERE execution_status = 'queued';

    CREATE TRIGGER routine_run_follows_turn AFTER UPDATE OF execution_status ON turns
    WHEN NEW.source = 'routine' AND NEW.execution_status <> 'cancelling'
    BEGIN
      UPDATE routine_runs SET status = NEW.execution_status, ended_at_ms = NEW.ended_at_ms
        WHERE turn_id = NEW.id;
    END;

    CREATE TRIGGER routine_status_on_new_run AFTER INSERT ON routine_runs
    BEGIN
      UPDATE routines SET last_status = NEW.status WHERE id = NEW.routine_id;
    END;

    CREATE TRIGGER routine_status_on_run_change AFTER UPDATE OF status ON routine_runs
    BEGIN
      UPDATE routines SET last_status = NEW.status WHERE id = NEW.routine_id;
    END;

    PRAGMA user_version = 7;
  `)
}
