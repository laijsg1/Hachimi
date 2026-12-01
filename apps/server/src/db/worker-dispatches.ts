import { ensureTaskChain } from './task-chains.ts'
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { readFrozenContext } from './primary-read.ts'
import { routerBatchSources } from './router-batches.ts'
import { insertTask, readTurnInput, storeTurnInput } from './primary-tasks.ts'

export type DispatchInput = {
  dispatchKey: string; title: string; instruction: string; attachmentIds?: string[]; desktop?: boolean
  complexityScore?: number
}

export function dispatchInTransaction(db: DatabaseSync, router: TurnV2, callId: string, input: DispatchInput, now: number) {
  if (router.source !== 'router' || !['queued', 'running'].includes(router.executionStatus)) return
  if (db.prepare('SELECT 1 FROM worker_dispatches WHERE router_turn_id = ?').get(router.id)) return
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
      title, instruction, attachment_ids, input_watermark_seq, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(dispatchKey, router.id, input.dispatchKey, router.userMessageId, task.id, input.title, input.instruction,
    JSON.stringify(attachmentIds), router.inputWatermarkSeq, now)
  storeTurnInput(db, task, {
    ...root, routing: { ...root.routing, complexityScore: input.complexityScore }, allowDesktop, desktop: root.desktop && allowDesktop, instruction: input.instruction,
    attachmentIds: attachmentIds.filter((id) => !imageIds.has(id)),
  })
  ensureTaskChain(db, task)
  return task
}
