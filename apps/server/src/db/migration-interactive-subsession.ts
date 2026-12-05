import type { DatabaseSync } from 'node:sqlite'

export const interactiveSubsessionVersion = 25

export function interactiveSubsessionSchema(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE steer_queue ADD COLUMN source_message_id TEXT;
    CREATE INDEX steer_consumed_source ON steer_queue(source_message_id) WHERE status='consumed' AND source_message_id IS NOT NULL;
    ALTER TABLE messages ADD COLUMN steps_json TEXT;
    ALTER TABLE turns ADD COLUMN steps_json TEXT;
    ALTER TABLE session_bindings ADD COLUMN auto_compacted_at_ms INTEGER CHECK (auto_compacted_at_ms >= 0);
    ALTER TABLE session_bindings ADD COLUMN auto_compact_epoch TEXT;
    ALTER TABLE session_bindings ADD COLUMN auto_compact_failures INTEGER NOT NULL DEFAULT 0 CHECK (auto_compact_failures >= 0);
    ALTER TABLE session_bindings ADD COLUMN auto_compact_failed_at_ms INTEGER CHECK (auto_compact_failed_at_ms >= 0);
    DROP TRIGGER task_threads_message;
    CREATE TRIGGER task_threads_message AFTER INSERT ON messages
      WHEN NEW.role IN ('user','assistant') OR (NEW.kind='system_notice' AND NEW.turn_id IS NOT NULL)
      BEGIN
        UPDATE task_threads SET version=version+1, last_active_at_ms=max(last_active_at_ms,NEW.created_at_ms),
          updated_at_ms=max(updated_at_ms,NEW.created_at_ms),
          latest_preview=CASE WHEN NEW.role <> 'user' THEN substr(NEW.text,1,1024) ELSE latest_preview END
        WHERE session_id=NEW.session_id;
      END;
    PRAGMA user_version = ${interactiveSubsessionVersion};
  `)
}
