import type { DatabaseSync } from 'node:sqlite'
import { archiveEntry, recordWorkerHandoff } from './context-archive.ts'
import { advanceCheckpointByExchange } from './context-checkpoint.ts'

export function contextSchema(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE messages ADD COLUMN reply_to_message_id TEXT REFERENCES messages(id);
    CREATE INDEX messages_reply_to ON messages(reply_to_message_id) WHERE reply_to_message_id IS NOT NULL;
    CREATE INDEX turns_context_origin ON turns(user_message_id);
    CREATE TABLE archived_exchanges (
      user_message_id TEXT PRIMARY KEY REFERENCES messages(id),
      session_id TEXT NOT NULL REFERENCES sessions(id),
      user_seq INTEGER NOT NULL,
      settled_seq INTEGER NOT NULL,
      settled_order INTEGER NOT NULL UNIQUE,
      entry_kind TEXT NOT NULL DEFAULT 'exchange' CHECK (entry_kind IN ('exchange','reminder','heartbeat','routine','legacy')),
      user_excerpt TEXT NOT NULL,
      attachment_summary TEXT NOT NULL DEFAULT '',
      assistant_excerpt TEXT NOT NULL,
      worker_turn_id TEXT REFERENCES turns(id),
      report_names TEXT NOT NULL DEFAULT '[]',
      folded_in_checkpoint INTEGER NOT NULL DEFAULT 0 CHECK (folded_in_checkpoint IN (0, 1)),
      settled_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX archived_exchanges_settled ON archived_exchanges(session_id, settled_order DESC);
    CREATE INDEX archived_exchanges_by_session ON archived_exchanges(session_id, user_seq);
    CREATE INDEX archived_exchanges_unfolded ON archived_exchanges(session_id, user_seq) WHERE folded_in_checkpoint = 0;
    CREATE TABLE worker_handoffs (
      worker_turn_id TEXT PRIMARY KEY REFERENCES turns(id),
      session_id TEXT NOT NULL REFERENCES sessions(id),
      origin_user_message_id TEXT NOT NULL REFERENCES messages(id),
      settled_seq INTEGER NOT NULL,
      settled_order INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('completed','cancelled','failed','interrupted_unknown')),
      headline TEXT NOT NULL,
      key_facts TEXT NOT NULL,
      report_manifest TEXT NOT NULL DEFAULT '[]',
      report_extract TEXT NOT NULL DEFAULT '',
      created_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX worker_handoffs_settled ON worker_handoffs(session_id, settled_order DESC);
    CREATE INDEX worker_handoffs_recent ON worker_handoffs(session_id, settled_seq DESC);
    CREATE VIRTUAL TABLE recall_fts USING fts5(
      doc_kind UNINDEXED, doc_id UNINDEXED, session_id UNINDEXED, seq UNINDEXED, title, body,
      tokenize = 'trigram case_sensitive 0'
    );
    DELETE FROM context_checkpoints;
  `)
  backfillContext(db)
  db.exec('PRAGMA user_version = 9')
}

function backfillContext(db: DatabaseSync) {
  const workers = db.prepare(`
    SELECT id, ended_at_ms FROM turns WHERE source = 'worker' AND ended_at_ms IS NOT NULL ORDER BY ended_at_ms, rowid
  `).all()
  for (const worker of workers) recordWorkerHandoff(db, String(worker.id), Number(worker.ended_at_ms))

  const roots = db.prepare(`
    SELECT m.id, m.session_id, m.turn_id, m.role, m.kind,
      max(m.created_at_ms, coalesce((SELECT max(t.ended_at_ms) FROM turns t WHERE t.user_message_id = m.id), 0)) AS settled_at
    FROM messages m LEFT JOIN turns t ON t.id = m.turn_id
    WHERE t.user_message_id = m.id OR (m.turn_id IS NULL AND m.role IN ('user','assistant')
      AND (m.kind IS NULL OR m.kind IN ('scheduled_reminder','worker_result')))
    ORDER BY settled_at, m.session_id, m.seq
  `).all()
  const sessions = new Map<string, number>()
  for (const root of roots) {
    const session = String(root.session_id)
    const at = Number(root.settled_at)
    const standalone = root.turn_id === null && root.role === 'assistant'
    const kind = standalone ? root.kind === 'scheduled_reminder' ? 'reminder' : root.kind === null ? 'heartbeat' : 'legacy' : undefined
    if (archiveEntry(db, session, String(root.id), at, kind)) sessions.set(session, at)
  }
  for (const [session, at] of sessions) advanceCheckpointByExchange(db, session, at)
}
