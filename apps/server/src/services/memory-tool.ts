import type { openDatabase } from '../db/database.ts'
import { memoryCategorySchema } from '@hachimi/protocol'
import type { TurnV2 } from '@hachimi/protocol'
import { z } from 'zod'
import { commitToolMemory, hasToolMemoryReceipt, readAuthenticatedTurnUserText, threadMayWriteMemory } from '../db/memory-tool.ts'
import { readMemory } from '../db/memory-items.ts'
import type { MemoryEdit } from '../db/memory-write.ts'
import { memoryBucket } from '../memory-format.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { withRedactor } from './connector-redaction.ts'
import type { GatewayEvents } from './gateway-events.ts'
import { verifyLiveMemoryToolGuard } from './memory-unlearn-guard.ts'
import type { MemoryGuardChannel } from './memory-unlearn-guard.ts'

const handle = z.string().trim().min(1).max(32)
export const memoryToolInput = z.strictObject({
  action: z.enum(['add', 'replace', 'remove']), target: z.enum(['user', 'memory']),
  category: memoryCategorySchema.optional(),
  content: z.string().trim().min(1).max(500).optional(), targetId: handle.optional(),
  targets: z.array(handle).min(1).max(8).optional(), oldText: z.string().trim().min(1).max(200).optional(),
  privacy: z.boolean().optional(),
  tier: z.enum(['core', 'archival']).optional(),
  relearnOverride: z.boolean().describe(
    '仅当用户在本轮之后明确要求重新记住此前已遗忘的事实时设为 true；常规保存或后台整理严禁传入。',
  ).optional(),
})
// JSON-RPC IDs are scoped to the turn. Tag strings to keep "42" distinct
// from 42 without escaping or expanding a maximum-length request ID.
export function memoryToolCallId(id: string | number) {
  return 'memory:' + (typeof id === 'string' ? 's:' + id : id)
}

export type MemoryOrigin = { homeScope?: string; minCreatedRevision?: number }
type Options = {
  db: ReturnType<typeof openDatabase>
  vault: VaultStore
  events: GatewayEvents
  memoryCredentials?: readonly string[]
  memoryChannel?: MemoryGuardChannel | (() => MemoryGuardChannel | undefined)
  shutdown?: AbortSignal
  onMemoryChanged?: (origin: MemoryOrigin) => void
}

export async function writeToolMemory(ctx: Options, task: TurnV2, kind: 'router' | 'thread', toolCallId: string, input: unknown) {
  const parsed = memoryToolInput.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'invalid_memory_arguments' }
  const { action, target, category, targetId, targets, oldText, content, privacy, tier, relearnOverride } = parsed.data
  const selectors = Number(!!targetId) + Number(!!targets) + Number(!!oldText)
  if ((action === 'add' ? selectors !== 0 : selectors !== 1) || (action === 'remove') === Boolean(content)
    || (privacy !== undefined && action !== 'remove') || (category !== undefined && action === 'remove')
    || (tier !== undefined && action === 'remove')
    || (relearnOverride !== undefined && action === 'remove')
    || (targets && action !== 'replace')) {
    return { ok: false, error: 'invalid_memory_arguments' }
  }
  const refs = targets ?? (targetId ? [targetId] : [])
  const bucket = action === 'add' && category ? memoryBucket(category) : target
  const resolvedCategory = category && memoryBucket(category) === bucket ? category : undefined
  const edit: MemoryEdit = action === 'remove'
    ? { op: privacy ? 'forget' : 'retire', bucket: target, targets: refs }
    : {
      op: action,
      content: content!,
      bucket,
      ...(resolvedCategory && { category: resolvedCategory }),
      ...(relearnOverride && { relearnOverride: true }),
      ...(tier && { tier }),
      targets: refs,
    }

  let guardOptions: { guardForgetRevision?: number; clearGuardIds?: readonly string[] } | undefined
  if (action !== 'remove' && !hasToolMemoryReceipt(ctx.db, task.id, toolCallId)) {
    if (kind === 'thread' && !threadMayWriteMemory(ctx.db, task)) {
      return { ok: false, error: 'memory_write_not_allowed_in_automated_turn' }
    }
    const authenticatedUserMessage = relearnOverride === true ? readAuthenticatedTurnUserText(ctx.db, task) : undefined
    if (relearnOverride === true && !authenticatedUserMessage) {
      return { ok: false, error: 'memory_write_not_allowed_in_automated_turn' }
    }
    const redactedContent = withRedactor(ctx.vault, redact => redact(content!).trim(),
      { allowUnconfigured: true, credentials: ctx.memoryCredentials })
    if (redactedContent) {
      const channel = typeof ctx.memoryChannel === 'function' ? ctx.memoryChannel() : ctx.memoryChannel
      const verification = await verifyLiveMemoryToolGuard(ctx.db, {
        bucket,
        redactedContent,
        relearnOverride: relearnOverride === true,
        authenticatedUserMessage,
        turnMemoryRevision: task.memoryRevision,
        sessionId: task.sessionId,
        turnId: task.id,
        channel,
        shutdown: ctx.shutdown,
        redact: text => withRedactor(ctx.vault, r => r(text),
          { allowUnconfigured: true, credentials: ctx.memoryCredentials }),
      })
      if (!verification.ok) {
        const hint = verification.error === 'memory_forgotten_guard_blocked'
          ? '该记忆曾被用户要求遗忘，禁止自动复写。仅当用户在本轮之后明确要求重新记住时，才可传入 relearnOverride: true。'
          : verification.error === 'memory_relearn_not_authorized'
            ? '当前用户原始消息并未明确要求重新记住该已遗忘事实，禁止使用 relearnOverride 绕过遗忘保护。'
            : verification.error === 'memory_relearn_composite_guard_conflict'
              ? '该已遗忘记录包含用户未重新授权的其他遗忘事实，为防止连带解除保护，系统拒绝自动覆盖；请不要强行覆写。'
              : '无法核验候选记忆是否与已遗忘内容冲突，请稍后重试。'
        return {
          ok: false,
          error: verification.error,
          hint,
        }
      }
      guardOptions = {
        guardForgetRevision: verification.guardForgetRevision,
        clearGuardIds: verification.clearGuardIds,
      }
    }
  }

  const { changed, ...result } = withRedactor(ctx.vault,
    redact => commitToolMemory(ctx.db, task, kind, toolCallId, edit, oldText, redact, guardOptions),
    { allowUnconfigured: true, credentials: ctx.memoryCredentials })
  if (changed) {
    ctx.onMemoryChanged?.(changed)
    ctx.events.persistent({ type: 'memory.updated', memory: readMemory(ctx.db) })
  }
  return result
}
