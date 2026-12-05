import { ensureTaskChain } from './task-chains.ts'
import { supersedeTakeoverWaits } from './desktop-takeover.ts'
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { readFrozenContext } from './primary-read.ts'
import { routerBatchSources } from './router-batches.ts'
import { insertTask, readTurnInput, storeTurnInput } from './primary-tasks.ts'

export type DispatchInput = {
  dispatchKey: string; title: string; instruction: string; attachmentIds?: string[]; desktop?: boolean
  chainId?: string; continueTurnId?: string; complexityScore?: number
}

function resolveTargetChain(db: DatabaseSync, router: TurnV2, chainId?: string, continueTurnId?: string) {
  if (!chainId && !continueTurnId) return { ok: true as const, chainId: undefined, predecessor: undefined }
  let resolvedChain = chainId
  if (chainId) {
    const owned = db.prepare('SELECT 1 FROM task_chains WHERE id=? AND primary_session_id=? AND thread_session_id IS NULL')
      .get(chainId, router.sessionId)
    if (!owned) return { ok: false as const }
  }
  if (continueTurnId) {
    const row = db.prepare(`
      SELECT c.id AS chain_id FROM task_chain_turns m
      JOIN turns t ON t.id = m.turn_id
      JOIN task_chains c ON c.id = m.chain_id
      WHERE m.turn_id = ? AND t.session_id = ? AND t.source = 'worker' AND t.input_watermark_seq <= ?
        AND c.primary_session_id = ? AND c.thread_session_id IS NULL
    `).get(continueTurnId, router.sessionId, router.inputWatermarkSeq, router.sessionId)
    if (typeof row?.chain_id !== 'string') return { ok: false as const }
    if (resolvedChain && resolvedChain !== row.chain_id) return { ok: false as const }
    resolvedChain = row.chain_id
  }
  if (!resolvedChain) return { ok: false as const }
  const visible = db.prepare(`
    SELECT m.turn_id FROM task_chain_turns m JOIN turns t ON t.id = m.turn_id
    WHERE m.chain_id = ? AND t.session_id = ? AND t.source = 'worker' AND t.input_watermark_seq <= ?
    ORDER BY t.rowid DESC LIMIT 1
  `).get(resolvedChain, router.sessionId, router.inputWatermarkSeq)
  if (typeof visible?.turn_id !== 'string') return { ok: false as const }
  const activeTurn = db.prepare(`
    SELECT 1 FROM task_chain_turns m JOIN turns t ON t.id = m.turn_id
    WHERE m.chain_id = ? AND t.execution_status IN ('queued','running','cancelling') LIMIT 1
  `).get(resolvedChain)
  const lockedBinding = db.prepare("SELECT 1 FROM session_bindings WHERE chain_id = ? AND status IN ('busy','draining') LIMIT 1").get(resolvedChain)
  const pendingSteer = db.prepare(`
    SELECT 1 FROM task_chain_turns m JOIN steer_queue s ON s.target_turn_id = m.turn_id
    WHERE m.chain_id = ? AND s.status IN ('pending','dispatching') LIMIT 1
  `).get(resolvedChain)
  const wrongChainHandback = db.prepare(`
    SELECT 1 FROM worker_handbacks
    WHERE chain_id = ? AND reason = 'wrong_chain'
      AND (origin_user_message_id = ? OR origin_user_message_id IN (
        SELECT message_id FROM router_batch_members WHERE leader_id = ?
      ))
    LIMIT 1
  `).get(resolvedChain, router.userMessageId, router.id)
  if (activeTurn || lockedBinding || pendingSteer || wrongChainHandback) return { ok: false as const }
  return { ok: true as const, chainId: resolvedChain, predecessor: continueTurnId ?? visible.turn_id }
}

export function dispatchInTransaction(db: DatabaseSync, router: TurnV2, callId: string, input: DispatchInput, now: number) {
  if (router.source !== 'router' || !['queued', 'running'].includes(router.executionStatus)) return
  if (db.prepare('SELECT 1 FROM worker_dispatches WHERE router_turn_id = ?').get(router.id)) return
  const target = resolveTargetChain(db, router, input.chainId, input.continueTurnId)
  if (!target.ok) return
  const root = readTurnInput(db, router.id)
  const members = routerBatchSources(db, router.sessionId, router.userMessageId)
  const uploads = members.length > 1 ? members.flatMap((member) => member.attachmentIds) : root.attachmentIds
  const imageIds = new Set(members.length > 1 ? members.flatMap((member) => member.replyTo?.imageIds ?? [])
    : readFrozenContext(db, router.id).replyTo?.imageIds)
  const allowed = new Set([...uploads, ...imageIds])
  if (!(input.attachmentIds ?? []).every((id) => allowed.has(id)) || (input.desktop === true && !root.allowDesktop)) return
  const attachmentIds = members.length > 1 ? [...allowed] : input.attachmentIds ?? []
  const allowDesktop = root.allowDesktop && input.desktop !== false
  const dispatchKey = createHash('sha256').update(JSON.stringify([router.id, callId])).digest('hex')
  const task = insertTask(db, {
    sessionId: router.sessionId, userMessageId: router.userMessageId, parentTurnId: router.id, dispatchKey,
    source: 'worker', title: input.title.trim(), inputWatermarkSeq: router.inputWatermarkSeq,
    memoryRevision: router.memoryRevision, runEpoch: router.runEpoch, now,
  })
  db.prepare(`
    INSERT INTO worker_dispatches(dispatch_key, router_turn_id, request_key, origin_user_message_id, worker_turn_id,
      title, instruction, attachment_ids, input_watermark_seq, target_chain_id, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(dispatchKey, router.id, input.dispatchKey, router.userMessageId, task.id, input.title, input.instruction,
    JSON.stringify(attachmentIds), router.inputWatermarkSeq, target.chainId ?? null, now)
  storeTurnInput(db, task, {
    ...root, routing: { ...root.routing, complexityScore: input.complexityScore }, allowDesktop, desktop: root.desktop && allowDesktop, instruction: input.instruction,
    attachmentIds: attachmentIds.filter((id) => !imageIds.has(id)),
  })
  ensureTaskChain(db, task, target.predecessor)
  if (target.chainId) supersedeTakeoverWaits(db, { chainId: target.chainId }, now)
  return task
}
