import type { z } from 'zod'
import { chatDreamHumanClipBytes } from '../db/chat-dream-corpus.ts'
import type { ExistingChatDreamWatch } from '../db/chat-dream-corpus.ts'
import type { ChatWatchResolution } from '../db/chat-dream-watch-write.ts'
import { limitBytesHeadTail } from '../db/context-text.ts'
import { recordClippedHumanMessages } from '../memory-pipeline-telemetry.ts'
import type { AttemptTelemetryBuffer } from '../memory-pipeline-telemetry.ts'
import { VaultError } from '../security/vault-store.ts'
import {
  chatDismissReaskPrompt,
  chatDismissReaskSchema,
  chatRadarDreamReplySchema,
} from './chat-dream-prompts.ts'
import { memoryInference, redacted } from './memory-reviewer.ts'
import type { MemoryInference } from './memory-reviewer.ts'

export function isVaultLockedError(error: unknown): boolean {
  return error instanceof VaultError && error.code === 'vault_locked'
}

export function clipRedactedHumanText(
  redactedText: string,
  buffer?: AttemptTelemetryBuffer,
): string {
  if (Buffer.byteLength(redactedText) <= chatDreamHumanClipBytes) return redactedText
  recordClippedHumanMessages(buffer, 1)
  return limitBytesHeadTail(redactedText, chatDreamHumanClipBytes, 0.5)
}

export async function confirmDismissedReasks(
  deps: MemoryInference,
  checks: readonly {
    opId: string
    topicKey: string
    title: string
    dismissedAtMs: number
    humanMessages: Array<{ id: string; text: string }>
  }[],
  productSessionId?: string,
): Promise<Set<string>> {
  if (checks.length === 0) return new Set()
  const payload = redacted(deps, (redact) => ({
    candidates: checks.map((c) => ({
      opId: c.opId,
      topicKey: c.opId,
      title: redact(c.title),
      dismissedAtMs: c.dismissedAtMs,
    })),
    humanMessages: checks.flatMap((c) =>
      c.humanMessages.map((m) => ({
        opId: c.opId,
        topicKey: c.opId,
        id: m.id,
        text: limitBytesHeadTail(redact(m.text), chatDreamHumanClipBytes, 0.5),
      }))),
  }))
  const result = await memoryInference(
    deps,
    'hydrogen',
    chatDismissReaskPrompt,
    payload,
    chatDismissReaskSchema,
    productSessionId,
    productSessionId ? 'memory_review' : 'memory_dream',
  )
  const validOpIds = new Set(checks.map((c) => c.opId))
  return new Set(result.reaskedTopics.filter((id) => validOpIds.has(id)))
}

export function resolveValidResolutions(
  rawResolutions: ReadonlyArray<z.infer<typeof chatRadarDreamReplySchema>['resolutions'][number]>,
  validMessageIds: ReadonlySet<string>,
  existingWatches: readonly ExistingChatDreamWatch[],
): ChatWatchResolution[] {
  const chatWatchIds = new Set(existingWatches.filter((w) => w.connectorKind === 'chat').map((w) => w.id))
  const resolved: ChatWatchResolution[] = []
  const seen = new Set<string>()
  for (const item of rawResolutions) {
    if (!chatWatchIds.has(item.watchId) || seen.has(item.watchId)) continue
    const evidenceMessageIds = [...new Set(item.evidenceMessageIds.filter((id) => validMessageIds.has(id)))]
    if (evidenceMessageIds.length === 0) continue
    seen.add(item.watchId)
    resolved.push({ watchId: item.watchId, basis: 'explicit_resolution', evidenceMessageIds })
  }
  return resolved
}
