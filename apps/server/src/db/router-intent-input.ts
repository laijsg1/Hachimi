import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { z } from 'zod'
import { readTransaction } from './database.ts'
import { readFrozenContext } from './primary-read.ts'
import { liveRouter } from './router-owner.ts'

const identity = z.strictObject({ turnId: z.string().min(1), generation: z.int().positive() })
export const routerIntentInputSchema = z.strictObject({
  version: z.literal(1),
  sourceMessageId: z.string().min(1),
  originUserText: z.string(),
  replyToMessageId: z.string().min(1).nullable(),
  referencedWorker: identity.nullable(),
  activeWorkers: z.array(identity.extend({ originUserText: z.string() })),
})
export type RouterIntentInput = z.infer<typeof routerIntentInputSchema>

export function readRouterIntentInputInTransaction(db: DatabaseSync, task: TurnV2, observed: RouterIntentInput['activeWorkers'] = [],
  includeAdmission = false) {
  if (!liveRouter(db, task)) return
  const origin = db.prepare("SELECT text, reply_to_message_id FROM messages WHERE id = ? AND session_id = ? AND role = 'user'")
    .get(task.userMessageId, task.sessionId)
  if (typeof origin?.text !== 'string') return
  const snapshot = readFrozenContext(db, task.id)
  const earlier = [...observed, ...(includeAdmission ? snapshot.controlTargets ?? [] : [])]
  const targets = earlier.map(({ turnId, generation }) => ({ id: turnId, generation }))
  const workers = db.prepare(`
    SELECT t.id, t.generation, m.text FROM turns t JOIN messages m ON m.id = t.user_message_id
    WHERE t.session_id = ? AND t.run_epoch = ? AND t.source = 'worker'
      AND (t.execution_status IN ('queued','running') OR EXISTS (
        SELECT 1 FROM json_each(?) j WHERE j.value ->> '$.id' = t.id AND j.value ->> '$.generation' = t.generation
      ))
      AND m.session_id = t.session_id AND m.role = 'user' ORDER BY t.rowid
  `).all(task.sessionId, task.runEpoch, JSON.stringify(targets)).map(({ id, generation, text }) => ({
    turnId: String(id), generation: Number(generation), originUserText: String(text),
  }))
  const ref = snapshot.replyTo?.activeWorker
  return routerIntentInputSchema.parse({
    version: 1, sourceMessageId: task.userMessageId, originUserText: origin.text, replyToMessageId: origin.reply_to_message_id,
    referencedWorker: ref ? { turnId: ref.id, generation: ref.generation } : null,
    activeWorkers: workers,
  })
}

export function readRouterIntentInput(db: DatabaseSync, task: TurnV2, includeAdmission = false) {
  return readTransaction(db, () => readRouterIntentInputInTransaction(db, task, [], includeAdmission))
}

export function hasControlContext(input: RouterIntentInput) {
  return Boolean(input.referencedWorker || input.activeWorkers.length)
}
