import type { DatabaseSync } from 'node:sqlite'

export const sessionCacheV5Version = 23

export function sessionCacheV5Schema(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE session_bindings ADD COLUMN storage_confirmed INTEGER NOT NULL DEFAULT 1 CHECK(storage_confirmed IN (0,1));
    ALTER TABLE session_bindings ADD COLUMN cancelled_notice INTEGER NOT NULL DEFAULT 0 CHECK(cancelled_notice IN (0,1));
    ALTER TABLE session_bindings ADD COLUMN home_purged_at_ms INTEGER CHECK(home_purged_at_ms>=0);
    ALTER TABLE session_bindings ADD COLUMN workdir_purged_at_ms INTEGER CHECK(workdir_purged_at_ms>=0);
    ALTER TABLE steer_queue ADD COLUMN source_message_seq INTEGER CHECK(source_message_seq>0);
    ALTER TABLE attachments ADD COLUMN report_scope TEXT;

    CREATE TABLE session_deliveries_v23 (
      id TEXT PRIMARY KEY, home_scope TEXT NOT NULL REFERENCES session_bindings(home_scope),
      turn_id TEXT NOT NULL REFERENCES turns(id), generation INTEGER NOT NULL CHECK(generation>0),
      attempt_no INTEGER NOT NULL CHECK(attempt_no>0), run_epoch TEXT NOT NULL,
      fence INTEGER NOT NULL, origin_message_id TEXT NOT NULL REFERENCES messages(id),
      members_json TEXT NOT NULL CHECK(json_valid(members_json)),
      target_json TEXT NOT NULL CHECK(json_valid(target_json)),
      state TEXT NOT NULL CHECK(state IN ('prepared','sending','committed','cancelled','unknown','abandoned')),
      UNIQUE(turn_id,generation,attempt_no)
    ) STRICT;
    INSERT INTO session_deliveries_v23(rowid,id,home_scope,turn_id,generation,attempt_no,run_epoch,
      fence,origin_message_id,members_json,target_json,state)
    SELECT rowid,id,home_scope,turn_id,generation,attempt_no,run_epoch,fence,origin_message_id,members_json,target_json,state
    FROM session_deliveries;
    DROP TABLE session_deliveries;
    ALTER TABLE session_deliveries_v23 RENAME TO session_deliveries;
    CREATE UNIQUE INDEX sc_one_delivery ON session_deliveries(home_scope)
      WHERE state IN ('prepared','sending');

    PRAGMA user_version = ${sessionCacheV5Version};
  `)
}
