import type { openDatabase } from '../db/database.ts'
import { memoryCategorySchema } from '@hachimi/protocol'
import type { TurnV2 } from '@hachimi/protocol'
import { z } from 'zod'
import { commitToolMemory } from '../db/memory-tool.ts'
import { readMemory } from '../db/memory-items.ts'
import type { MemoryEdit } from '../db/memory-write.ts'
import { memoryBucket } from '../memory-format.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { withRedactor } from './connector-redaction.ts'
import type { GatewayEvents } from './gateway-events.ts'

const handle = z.string().trim().min(1).max(32)
export const memoryToolInput = z.strictObject({
  action: z.enum(['add', 'replace', 'remove']), target: z.enum(['user', 'memory']),
  category: memoryCategorySchema.optional(),
  content: z.string().trim().min(1).max(500).optional(), targetId: handle.optional(),
  targets: z.array(handle).min(1).max(8).optional(), oldText: z.string().trim().min(1).max(200).optional(),
  privacy: z.boolean().optional(),
})
// JSON-RPC IDs are scoped to the turn. Tag strings to keep "42" distinct
// from 42 without escaping or expanding a maximum-length request ID.
export function memoryToolCallId(id: string | number) {
  return 'memory:' + (typeof id === 'string' ? 's:' + id : id)
}

export type MemoryOrigin = { homeScope?: string; minCreatedRevision?: number }
type Options = { db: ReturnType<typeof openDatabase>; vault: VaultStore; events: GatewayEvents; memoryCredentials?: readonly string[]
  onMemoryChanged?: (origin: MemoryOrigin) => void }

export function writeToolMemory(ctx: Options, task: TurnV2, kind: 'router' | 'thread', toolCallId: string, input: unknown) {
  const parsed = memoryToolInput.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'invalid_memory_arguments' }
  const { action, target, category, targetId, targets, oldText, content, privacy } = parsed.data
  const selectors = Number(!!targetId) + Number(!!targets) + Number(!!oldText)
  if ((action === 'add' ? selectors !== 0 : selectors !== 1) || (action === 'remove') === Boolean(content)
    || (privacy !== undefined && action !== 'remove') || (category !== undefined && action === 'remove')
    || (targets && action !== 'replace')) {
    return { ok: false, error: 'invalid_memory_arguments' }
  }
  const refs = targets ?? (targetId ? [targetId] : [])
  const bucket = action === 'add' && category ? memoryBucket(category) : target
  const resolvedCategory = category && memoryBucket(category) === bucket ? category : undefined
  const edit: MemoryEdit = action === 'remove'
    ? { op: privacy ? 'forget' : 'retire', bucket: target, targets: refs }
    : { op: action, content: content!, bucket, ...(resolvedCategory && { category: resolvedCategory }), targets: refs }
  const { changed, ...result } = withRedactor(ctx.vault,
    redact => commitToolMemory(ctx.db, task, kind, toolCallId, edit, oldText, redact),
    { allowUnconfigured: true, credentials: ctx.memoryCredentials })
  if (changed) {
    ctx.onMemoryChanged?.(changed)
    ctx.events.persistent({ type: 'memory.updated', memory: readMemory(ctx.db) })
  }
  return result
}
