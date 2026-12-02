import type { DatabaseSync } from 'node:sqlite'

export const sessionCacheVersion = 20

export function sessionCacheSchema(db: DatabaseSync) {
  db.exec(`
    CREATE UNIQUE INDEX sc_thread_owner ON task_threads(primary_session_id,session_id);

    CREATE TABLE task_chains (
      id TEXT PRIMARY KEY,
      primary_session_id TEXT NOT NULL REFERENCES sessions(id),
      thread_session_id TEXT UNIQUE,
      root_turn_id TEXT NOT NULL UNIQUE REFERENCES turns(id),
      FOREIGN KEY(primary_session_id,thread_session_id)
        REFERENCES task_threads(primary_session_id,session_id)
    ) STRICT;

    CREATE TABLE task_chain_turns (
      turn_id TEXT PRIMARY KEY REFERENCES turns(id),
      chain_id TEXT NOT NULL REFERENCES task_chains(id)
    ) STRICT;
    CREATE INDEX sc_chain_members ON task_chain_turns(chain_id,turn_id);

    CREATE TABLE router_sessions (
      primary_session_id TEXT PRIMARY KEY REFERENCES sessions(id),
      last_consumed_seq INTEGER NOT NULL DEFAULT 0 CHECK(last_consumed_seq>=0),
      settled_order INTEGER NOT NULL DEFAULT 0 CHECK(settled_order>=0),
      memory_revision INTEGER NOT NULL DEFAULT 0 CHECK(memory_revision>=0),
      ambient_revision INTEGER NOT NULL DEFAULT 0 CHECK(ambient_revision>=0),
      active_tasks_digest TEXT,
      projection_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(projection_json))
    ) STRICT;

    CREATE TABLE session_bindings (
      home_scope TEXT PRIMARY KEY,
      chain_id TEXT REFERENCES task_chains(id),
      router_id TEXT REFERENCES router_sessions(primary_session_id),
      account_id TEXT NOT NULL, credential_fingerprint TEXT NOT NULL,
      storage_backend TEXT NOT NULL, cwd TEXT NOT NULL, project_identity TEXT,
      report_scope TEXT, agy_session_id TEXT, provider_version TEXT,
      negotiated_model TEXT, thought_level TEXT, tool_profile TEXT NOT NULL,
      mcp_signature TEXT NOT NULL, environment_digest TEXT NOT NULL,
      last_model_call_ms INTEGER CHECK(last_model_call_ms>=0),
      estimated_context_tokens INTEGER CHECK(estimated_context_tokens>=0),
      status TEXT NOT NULL CHECK(status IN ('new','ready','busy','draining','invalid')),
      invalidation_reason TEXT,
      version INTEGER NOT NULL DEFAULT 0 CHECK(version>=0),
      owner_turn_id TEXT REFERENCES turns(id), owner_generation INTEGER,
      owner_epoch TEXT, last_process_id TEXT, last_process_generation INTEGER,
      CHECK((chain_id IS NULL) <> (router_id IS NULL)),
      CHECK(router_id IS NULL OR report_scope IS NULL),
      CHECK((status IN ('busy','draining') AND owner_turn_id IS NOT NULL
        AND owner_generation IS NOT NULL AND owner_generation>0 AND owner_epoch IS NOT NULL)
        OR (status NOT IN ('busy','draining') AND owner_turn_id IS NULL
        AND owner_generation IS NULL AND owner_epoch IS NULL)),
      CHECK(status<>'ready' OR (agy_session_id IS NOT NULL AND negotiated_model IS NOT NULL)),
      CHECK(status<>'invalid' OR invalidation_reason IS NOT NULL)
    ) STRICT;
    CREATE UNIQUE INDEX sc_worker_live ON session_bindings(chain_id) WHERE status<>'invalid';
    CREATE UNIQUE INDEX sc_router_live ON session_bindings(router_id) WHERE status<>'invalid';
    CREATE INDEX sc_purge ON session_bindings(status,last_model_call_ms);

    CREATE TABLE session_deliveries (
      id TEXT PRIMARY KEY, home_scope TEXT NOT NULL REFERENCES session_bindings(home_scope),
      turn_id TEXT NOT NULL REFERENCES turns(id), generation INTEGER NOT NULL CHECK(generation>0),
      attempt_no INTEGER NOT NULL CHECK(attempt_no>0), run_epoch TEXT NOT NULL,
      fence INTEGER NOT NULL, origin_message_id TEXT NOT NULL REFERENCES messages(id),
      members_json TEXT NOT NULL CHECK(json_valid(members_json)),
      target_json TEXT NOT NULL CHECK(json_valid(target_json)),
      state TEXT NOT NULL CHECK(state IN ('prepared','sending','committed','unknown','abandoned')),
      UNIQUE(turn_id,generation,attempt_no)
    ) STRICT;
    CREATE UNIQUE INDEX sc_one_delivery ON session_deliveries(home_scope)
      WHERE state IN ('prepared','sending');

    ALTER TABLE usage_calls ADD COLUMN home_scope TEXT REFERENCES session_bindings(home_scope);
    CREATE UNIQUE INDEX sc_physical_call ON usage_calls(home_scope,acp_session_id,gen_rowid)
      WHERE home_scope IS NOT NULL AND gen_rowid IS NOT NULL;

    PRAGMA user_version=20;
  `)
}
