import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { taskChainId } from './task-chains.ts'

export const commandWaitVersion = 43

export function ensureCommandWaitTable(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS command_waits (
      id TEXT PRIMARY KEY, job_id TEXT, kind TEXT NOT NULL CHECK(kind IN ('human','process')),
      session_id TEXT NOT NULL REFERENCES sessions(id), chain_id TEXT NOT NULL REFERENCES task_chains(id),
      turn_id TEXT NOT NULL UNIQUE REFERENCES turns(id), source_generation INTEGER NOT NULL,
      message TEXT NOT NULL, expires_at_ms INTEGER NOT NULL, created_at_ms INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('waiting','resumed','cancelled','superseded','interrupted')),
      resumed_turn_id TEXT UNIQUE REFERENCES turns(id), event TEXT,
      CHECK((job_id IS NULL) = (kind='human'))
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS command_wait_chain ON command_waits(chain_id) WHERE status='waiting';
  `)
}

export function commandWaitSchema(db: DatabaseSync) {
  ensureCommandWaitTable(db)
  db.exec(`PRAGMA user_version = ${commandWaitVersion};`)
}

export type PendingCommandWait = { id: string; jobId?: string; message: string; expiresAtMs: number }

export function newerChainTurn(db: DatabaseSync, chain: string, turnId: string) {
  return Boolean(db.prepare(`SELECT 1 FROM task_chain_turns m JOIN turns t ON t.id=m.turn_id
    WHERE m.chain_id=? AND t.id<>? AND (t.rowid > (SELECT rowid FROM turns WHERE id=?)
      OR t.execution_status IN ('queued','running','cancelling')) LIMIT 1`).get(chain, turnId, turnId))
    || Boolean(db.prepare(`SELECT 1 FROM task_chain_turns m JOIN steer_queue q ON q.target_turn_id=m.turn_id
      WHERE m.chain_id=? AND q.status IN ('pending','dispatching') LIMIT 1`).get(chain))
}

// Called inside the same transaction that settles the source and decides whether to notify the supervisor.
export function insertCommandWait(db: DatabaseSync, task: TurnV2, wait: PendingCommandWait, now: number) {
  const chain = taskChainId(db, task.id)
  if (!chain || newerChainTurn(db, chain, task.id)) return false
  db.prepare("UPDATE command_waits SET status='superseded' WHERE chain_id=? AND status='waiting'").run(chain)
  db.prepare(`INSERT INTO command_waits(id,job_id,kind,session_id,chain_id,turn_id,source_generation,
    message,expires_at_ms,created_at_ms,status) VALUES(?,?,?,?,?,?,?,?,?,?,'waiting')`).run(
    wait.id, wait.jobId ?? null, wait.jobId ? 'process' : 'human', task.sessionId, chain, task.id,
    task.generation, wait.message, wait.expiresAtMs, now)
  return true
}
