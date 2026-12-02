import type { DatabaseSync } from 'node:sqlite'

export const routerControlsVersion = 19

export function routerControlsSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE router_checks (
      router_turn_id TEXT PRIMARY KEY REFERENCES router_decisions(router_turn_id),
      session_id TEXT NOT NULL REFERENCES sessions(id),
      origin_id TEXT NOT NULL REFERENCES messages(id),
      generation INTEGER NOT NULL CHECK(generation>0),
      run_epoch TEXT NOT NULL,
      cause TEXT NOT NULL CHECK(cause IN ('proposal','fallback')),
      call_id TEXT, digest TEXT,
      action TEXT CHECK(action IN ('stop_worker','steer_worker')),
      target_id TEXT REFERENCES turns(id), target_gen INTEGER CHECK(target_gen>0),
      instruction TEXT,
      clean_json TEXT NOT NULL CHECK(json_valid(clean_json)),
      state TEXT NOT NULL CHECK(state IN ('draining','ready','verifying','done')),
      lease TEXT, deadline_ms INTEGER NOT NULL,
      verdict TEXT CHECK(verdict IN
        ('stop','steer','unrelated','ambiguous','failed','blocked','cancelled')),
      updated_ms INTEGER NOT NULL,
      CHECK (
        (cause='proposal' AND call_id IS NOT NULL AND digest IS NOT NULL
          AND action IS NOT NULL AND target_id IS NOT NULL AND target_gen IS NOT NULL
          AND ((action='stop_worker' AND instruction IS NULL) OR
               (action='steer_worker' AND instruction IS NOT NULL AND length(instruction)>0)))
        OR
        (cause='fallback' AND call_id IS NULL AND digest IS NULL AND action IS NULL
          AND target_id IS NULL AND target_gen IS NULL AND instruction IS NULL)
      ),
      CHECK ((state='verifying')=(lease IS NOT NULL)),
      CHECK ((state='done')=(verdict IS NOT NULL))
    ) STRICT;

    CREATE INDEX router_checks_work ON router_checks(state,deadline_ms)
      WHERE state<>'done';

    CREATE TABLE router_batches (
      leader_id TEXT PRIMARY KEY REFERENCES turns(id),
      high_seq INTEGER NOT NULL CHECK(high_seq>0),
      max_settled_order INTEGER NOT NULL CHECK(max_settled_order>=0),
      prompt_started INTEGER NOT NULL DEFAULT 0 CHECK(prompt_started IN (0,1)),
      reply_id TEXT REFERENCES messages(id)
    ) STRICT;

    CREATE TABLE router_batch_members (
      turn_id TEXT PRIMARY KEY REFERENCES turns(id),
      message_id TEXT NOT NULL UNIQUE REFERENCES messages(id),
      leader_id TEXT NOT NULL REFERENCES router_batches(leader_id),
      seq INTEGER NOT NULL CHECK(seq>0),
      UNIQUE(leader_id,seq)
    ) STRICT;

    PRAGMA user_version=19;
  `)
}
