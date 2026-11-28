import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { TaskBucket, TurnV2 } from '@hachimi/protocol'
import { readFrozenContext } from './primary-read.ts'
import { insertTask, readTurnInput, storeTurnInput } from './primary-tasks.ts'

export type DispatchInput = {
  dispatchKey: string; title: string; instruction: string; attachmentIds?: string[]; desktop?: boolean
  taskBucket?: TaskBucket; complexityScore?: number
}

export function dispatchInTransaction(db: DatabaseSync, router: TurnV2, callId: string, input: DispatchInput, now: number) {
  if (router.source !== 'router' || !['queued', 'running'].includes(router.executionStatus)) return
  if (db.prepare('SELECT 1 FROM worker_dispatches WHERE router_turn_id = ?').get(router.id)) return
  const root = readTurnInput(db, router.id)
  const imageIds = new Set(readFrozenContext(db, router.id).replyTo?.imageIds)
  const attachmentIds = input.attachmentIds ?? []
  const allowed = new Set([...root.attachmentIds, ...imageIds])
  if (!attachmentIds.every((id) => allowed.has(id)) || (input.desktop === true && !root.allowDesktop)) return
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
    ...root, routing: { ...root.routing, taskBucket: input.taskBucket, complexityScore: input.complexityScore }, allowDesktop, desktop: root.desktop && allowDesktop, instruction: input.instruction,
    attachmentIds: attachmentIds.filter((id) => !imageIds.has(id)),
  })
  return task
}
