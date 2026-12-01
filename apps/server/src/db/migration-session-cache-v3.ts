import type { DatabaseSync } from 'node:sqlite'

export const sessionCacheV3Version = 21

export function sessionCacheV3Schema(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE steer_queue
      ADD COLUMN kind TEXT NOT NULL DEFAULT 'steer' CHECK (kind IN ('steer', 'append'));

    ALTER TABLE worker_dispatches
      ADD COLUMN target_chain_id TEXT REFERENCES task_chains(id);

    ALTER TABLE session_bindings
      ADD COLUMN last_run_epoch TEXT;

    UPDATE session_bindings
    SET last_run_epoch = (
      SELECT d.run_epoch FROM session_deliveries d
      WHERE d.home_scope = session_bindings.home_scope AND d.state = 'committed'
      ORDER BY d.rowid DESC LIMIT 1
    )
    WHERE status = 'ready' AND last_run_epoch IS NULL;

    DROP INDEX IF EXISTS router_checks_work;
    CREATE TABLE router_checks_v21_tmp AS SELECT * FROM router_checks;
    DROP TABLE router_checks;

    ALTER TABLE router_decisions RENAME TO router_decisions_v20;
    CREATE TABLE router_decisions (
      router_turn_id TEXT PRIMARY KEY REFERENCES turns(id),
      origin_user_message_id TEXT NOT NULL REFERENCES messages(id),
      phase TEXT NOT NULL DEFAULT 'pending' CHECK (phase IN ('pending','committed','failed')),
      committed_action TEXT CHECK (committed_action IN (
        'direct_reply','dispatch_worker','stop_worker','steer_worker','append_worker',
        'ask_clarification','fallback_dispatch','open_task_thread'
      )),
      target_turn_id TEXT REFERENCES turns(id),
      target_generation INTEGER,
      allow_fallback_dispatch INTEGER NOT NULL CHECK (allow_fallback_dispatch IN (0, 1)),
      action_result_json TEXT,
      updated_at_ms INTEGER NOT NULL
    ) STRICT;
    INSERT INTO router_decisions SELECT * FROM router_decisions_v20;
    DROP TABLE router_decisions_v20;
    CREATE INDEX router_decisions_origin ON router_decisions(origin_user_message_id);
    CREATE UNIQUE INDEX router_decisions_pending_origin
      ON router_decisions(origin_user_message_id) WHERE phase = 'pending';

    CREATE TABLE router_checks (
      router_turn_id TEXT PRIMARY KEY REFERENCES router_decisions(router_turn_id),
      session_id TEXT NOT NULL REFERENCES sessions(id),
      origin_id TEXT NOT NULL REFERENCES messages(id),
      generation INTEGER NOT NULL CHECK(generation>0),
      run_epoch TEXT NOT NULL,
      cause TEXT NOT NULL CHECK(cause IN ('proposal','fallback')),
      call_id TEXT,
      digest TEXT,
      action TEXT CHECK(action IN ('stop_worker','steer_worker','append_worker')),
      target_id TEXT REFERENCES turns(id),
      target_gen INTEGER CHECK(target_gen>0),
      instruction TEXT,
      clean_json TEXT NOT NULL CHECK(json_valid(clean_json)),
      state TEXT NOT NULL CHECK(state IN ('draining','ready','verifying','done')),
      lease TEXT,
      deadline_ms INTEGER NOT NULL,
      verdict TEXT CHECK(verdict IN (
        'stop','steer','append','unrelated','ambiguous','failed','blocked','cancelled'
      )),
      updated_ms INTEGER NOT NULL,
      CHECK (
        (cause='proposal' AND call_id IS NOT NULL AND digest IS NOT NULL
          AND action IS NOT NULL AND target_id IS NOT NULL AND target_gen IS NOT NULL
          AND ((action='stop_worker' AND instruction IS NULL) OR
               (action IN ('steer_worker','append_worker') AND instruction IS NOT NULL AND length(instruction)>0)))
        OR
        (cause='fallback' AND call_id IS NULL AND digest IS NULL AND action IS NULL
          AND target_id IS NULL AND target_gen IS NULL AND instruction IS NULL)
      ),
      CHECK ((state='verifying')=(lease IS NOT NULL)),
      CHECK ((state='done')=(verdict IS NOT NULL))
    ) STRICT;
    INSERT INTO router_checks SELECT * FROM router_checks_v21_tmp;
    DROP TABLE router_checks_v21_tmp;
    CREATE INDEX router_checks_work ON router_checks(state, deadline_ms) WHERE state<>'done';

    CREATE TABLE worker_handbacks (
      id TEXT PRIMARY KEY,
      worker_turn_id TEXT NOT NULL UNIQUE REFERENCES turns(id),
      worker_generation INTEGER NOT NULL CHECK (worker_generation > 0),
      chain_id TEXT REFERENCES task_chains(id),
      primary_session_id TEXT NOT NULL REFERENCES sessions(id),
      origin_user_message_id TEXT NOT NULL UNIQUE REFERENCES messages(id),
      reason TEXT NOT NULL CHECK (reason IN ('wrong_chain','wrong_scope','missing_context','misrouted_control')),
      summary TEXT NOT NULL,
      suggested_action TEXT CHECK (suggested_action IN ('direct_reply','new_chain','open_task_thread','clarify','other_chain')),
      suggested_chain_id TEXT REFERENCES task_chains(id),
      router_turn_id TEXT NOT NULL UNIQUE REFERENCES turns(id),
      created_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX worker_handbacks_chain ON worker_handbacks(chain_id, created_at_ms);

    PRAGMA user_version = 21;
  `)
}
