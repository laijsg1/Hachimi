import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { z } from 'zod'
import { readTransaction } from './database.ts'
import { readFrozenContext } from './primary-read.ts'
import { routerBatchSources } from './router-batches.ts'
import { liveRouter } from './router-owner.ts'

const identity = z.strictObject({ turnId: z.string().min(1), generation: z.int().positive() })
const sourceSchema = z.strictObject({
  sourceMessageId: z.string().min(1), originUserText: z.string(),
  replyToMessageId: z.string().min(1).nullable(), referencedWorker: identity.nullable(),
})
const activeWorkers = z.array(identity.extend({ title: z.string().optional(), originUserText: z.string() }))
const singleInput = sourceSchema.extend({ version: z.literal(1), activeWorkers })
export const routerIntentInputSchema = z.discriminatedUnion('version', [
  singleInput,
  z.strictObject({ version: z.literal(2), messages: z.array(sourceSchema.extend({ seq: z.int().positive() })).min(2).max(4), activeWorkers }),
])
export type RouterIntentInput = z.infer<typeof routerIntentInputSchema>
export type RouterIntentSource = z.infer<typeof sourceSchema>

export function intentSources(input: RouterIntentInput) {
  if (input.version === 2) return input.messages
  const { sourceMessageId, originUserText, replyToMessageId, referencedWorker } = input
  return [{ sourceMessageId, originUserText, replyToMessageId, referencedWorker }]
}

function reference(target: ReturnType<typeof readFrozenContext>['replyTo']) {
  const worker = target?.activeWorker
  return worker ? { turnId: worker.id, generation: worker.generation } : null
}

export function readRouterIntentInputInTransaction(db: DatabaseSync, task: TurnV2, observed: RouterIntentInput['activeWorkers'] = [],
  includeAdmission = false) {
  if (!liveRouter(db, task)) return
  const origin = db.prepare("SELECT text, reply_to_message_id FROM messages WHERE id = ? AND session_id = ? AND role = 'user'")
    .get(task.userMessageId, task.sessionId)
  if (typeof origin?.text !== 'string') return
  const snapshot = readFrozenContext(db, task.id)
  const members = routerBatchSources(db, task.sessionId, task.userMessageId)
  const frozen = members.length > 1 ? members.flatMap((source) => source.controlTargets ?? []) : snapshot.controlTargets ?? []
  const earlier = [...observed, ...(includeAdmission ? frozen : [])]
  const targets = earlier.map(({ turnId, generation }) => ({ id: turnId, generation }))
  const workers = db.prepare(`
    SELECT t.id, t.generation, t.title, m.id AS origin_id, m.text FROM turns t JOIN messages m ON m.id = t.user_message_id
    WHERE t.session_id = ? AND t.run_epoch = ? AND t.source = 'worker'
      AND (t.execution_status IN ('queued','running','cancelling') OR EXISTS (
        SELECT 1 FROM json_each(?) j WHERE j.value ->> '$.id' = t.id AND j.value ->> '$.generation' = t.generation
      ))
      AND m.session_id = t.session_id AND m.role = 'user' ORDER BY t.rowid
  `).all(task.sessionId, task.runEpoch, JSON.stringify(targets)).map(({ id, generation, title, origin_id, text }) => {
    const sources = routerBatchSources(db, task.sessionId, String(origin_id))
    return { turnId: String(id), generation: Number(generation), title: String(title),
      originUserText: sources.length > 1 ? sources.map((source) => source.text).join('\n\n') : String(text) }
  })
  if (members.length > 1) return routerIntentInputSchema.parse({
    version: 2, activeWorkers: workers,
    messages: members.map((member) => ({
      seq: member.seq, sourceMessageId: member.messageId, originUserText: member.text,
      replyToMessageId: member.replyToMessageId, referencedWorker: reference(member.replyTo),
    })),
  })
  return routerIntentInputSchema.parse({
    version: 1, sourceMessageId: task.userMessageId, originUserText: origin.text, replyToMessageId: origin.reply_to_message_id,
    referencedWorker: reference(snapshot.replyTo), activeWorkers: workers,
  })
}

export function readRouterIntentInput(db: DatabaseSync, task: TurnV2, includeAdmission = false) {
  return readTransaction(db, () => readRouterIntentInputInTransaction(db, task, [], includeAdmission))
}

export function hasControlContext(input: RouterIntentInput) {
  return input.activeWorkers.length > 0 || intentSources(input).some((source) => source.referencedWorker)
}
