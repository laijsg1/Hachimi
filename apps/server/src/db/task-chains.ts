import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { readState } from './runtime-state.ts'

export function taskChainSchemaAvailable(db: DatabaseSync) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 20
}

export function taskChainId(db: DatabaseSync, turnId: string) {
  return db.prepare('SELECT chain_id FROM task_chain_turns WHERE turn_id=?').get(turnId)?.chain_id as string | undefined
}

export function ensureTaskChain(db: DatabaseSync, member: Pick<TurnV2, 'id' | 'sessionId' | 'source'>, predecessor?: string) {
  if (member.source !== 'worker' || !taskChainSchemaAvailable(db)) return
  const thread = db.prepare('SELECT primary_session_id, initial_turn_id FROM task_threads WHERE session_id=?').get(member.sessionId)
  const enginePrimary = readState(db, 'primary_session_id')
  const primary = thread?.primary_session_id ?? member.sessionId
  if (enginePrimary !== undefined && enginePrimary !== primary) throw new Error('task_chain_primary_mismatch')
  const threadId = thread ? member.sessionId : null
  const validate = db.prepare("SELECT 1 FROM turns WHERE id=? AND source='worker' AND session_id=?")
  if (!validate.get(member.id, member.sessionId)) throw new Error('task_chain_member_mismatch')
  const ownsChain = db.prepare('SELECT 1 FROM task_chains WHERE id=? AND primary_session_id=? AND thread_session_id IS ?')
  const existing = taskChainId(db, member.id)
  if (existing) {
    if (!ownsChain.get(existing, primary, threadId)) throw new Error('task_chain_owner_mismatch')
    return existing
  }
  const inherited = predecessor ? taskChainId(db, predecessor) : undefined
  if (predecessor && inherited) {
    if (!validate.get(predecessor, member.sessionId)) throw new Error('task_chain_member_mismatch')
    if (!ownsChain.get(inherited, primary, threadId)) throw new Error('task_chain_owner_mismatch')
    db.prepare('INSERT INTO task_chain_turns VALUES(?,?) ON CONFLICT(turn_id) DO NOTHING').run(member.id, inherited)
    if (taskChainId(db, member.id) !== inherited) throw new Error('task_chain_member_conflict')
    return inherited
  }
  const root = thread?.initial_turn_id ?? db.prepare(`
    WITH RECURSIVE prior(id) AS (
      SELECT ? UNION
      SELECT q.target_turn_id FROM steer_queue q JOIN prior p ON q.successor_turn_id=p.id
      WHERE q.status='consumed'
    )
    SELECT id FROM prior WHERE NOT EXISTS (
      SELECT 1 FROM steer_queue WHERE successor_turn_id=prior.id AND status='consumed'
    )
  `).get(predecessor ?? member.id)?.id
  if (typeof root !== 'string') throw new Error('task_chain_root_missing')
  if (!validate.get(root, member.sessionId)) throw new Error('task_chain_member_mismatch')
  db.prepare(`
    INSERT INTO task_chains(id,primary_session_id,thread_session_id,root_turn_id)
    VALUES(?,?,?,?) ON CONFLICT(root_turn_id) DO NOTHING
  `).run(randomUUID(), primary, threadId, root)
  const chain = db.prepare(`
    SELECT id FROM task_chains WHERE root_turn_id=? AND primary_session_id=? AND thread_session_id IS ?
  `).get(root, primary, threadId)?.id
  if (typeof chain !== 'string') throw new Error('task_chain_owner_mismatch')
  const add = db.prepare('INSERT INTO task_chain_turns VALUES(?,?) ON CONFLICT(turn_id) DO NOTHING')
  add.run(root, chain)
  add.run(member.id, chain)
  if (taskChainId(db, member.id) !== chain || taskChainId(db, root) !== chain) throw new Error('task_chain_member_conflict')
  return chain
}

export const unlockedTaskChain = `NOT EXISTS (
  SELECT 1 FROM task_chain_turns m JOIN session_bindings b ON b.chain_id=m.chain_id
  WHERE m.turn_id=t.id AND b.status IN ('busy','draining')
)`

export function chainHasUnavailableUploads(db: DatabaseSync, chainId: string, task: TurnV2) {
  return Boolean(db.prepare(`
    SELECT 1 FROM task_chain_turns member
    JOIN turns t ON t.id=member.turn_id
    JOIN turn_inputs i ON i.turn_id=t.id
    JOIN json_each(i.attachment_ids) wanted
    LEFT JOIN attachments a ON a.id=wanted.value AND a.stored=1 AND a.origin='upload' AND a.session_id=t.session_id
    WHERE member.chain_id=? AND t.session_id=? AND t.id<>? AND t.input_watermark_seq<=?
      AND t.execution_status IN ('completed','cancelled','failed','interrupted_unknown') AND a.id IS NULL
    LIMIT 1
  `).get(chainId, task.sessionId, task.id, task.inputWatermarkSeq))
}
