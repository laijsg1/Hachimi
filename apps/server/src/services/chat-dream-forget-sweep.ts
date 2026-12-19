import {
  commitChatForgetSweep,
  exactGuardIdentityMatches,
  hasPendingChatForgetSweep,
  listActiveGuardsForChatSweep,
  readPendingChatForgetSweep,
} from '../db/chat-dream-radar.ts'
import { limitBytes } from '../db/context-text.ts'
import type { openDatabase } from '../db/database.ts'
import { latestForgetRevision } from '../db/memory-forget-chain.ts'
import { stripDeferredBudgetMarker } from '../db/memory-observations.ts'
import type { ActiveForgottenGuard } from '../db/memory-forget-chain.ts'
import { readMemory } from '../db/memory-items.ts'
import type { MemoryEdit } from '../db/memory-write.ts'
import { chatDreamRadarSchemaAvailable } from '../db/migration-chat-dream-radar.ts'
import {
  compactDrops,
  createEmitOnce,
  dropHandler,
  mergeDropCounts,
  recordDropToCounts,
  recordTelemetryDrop,
} from '../memory-pipeline-telemetry.ts'
import {
  MemoryGuardVerificationUnavailable,
} from '../memory-pipeline-telemetry.ts'
import type {
  AttemptTelemetryBuffer,
  DropReasonCounts,
  MemoryPipelineStopReason,
} from '../memory-pipeline-telemetry.ts'
import { isVaultLockedError } from './chat-dream-helpers.ts'
import { chatForgetSweepPrompt, chatForgetSweepSchema } from './chat-dream-prompts.ts'
import {
  InvalidMemoryReply,
  MemoryModelUnavailable,
  MemoryPreempted,
  memoryInference,
  redacted,
} from './memory-reviewer.ts'
import type { MemoryInference } from './memory-reviewer.ts'
import { checkTextsAgainstForgottenGuards, filterGuardedEdits } from './memory-unlearn-guard.ts'
import type { z } from 'zod'

export type ChatDreamDeps = MemoryInference & {
  onAmbientChanged?: () => void
  onPrivacyChanged?: () => void
  publishMemory?: (memory: ReturnType<typeof readMemory>) => void
}

export type ChatGuardTarget = {
  key: string
  isWatch: boolean
  title: string
  anchor: string
  entityKind?: string | null
  entityId?: string | null
  publicSearchQuery?: string | null
}

export type GuardVerificationUnavailableReason =
  | 'vault_locked'
  | 'guards_unreadable'
  | 'forget_revision_stale'
  | 'preempted'
  | 'model_unavailable'
  | 'invalid_reply'
  | 'error'

export type ForgetGuardFilterResult =
  | {
      status: 'ok'
      allowedKeys: Set<string>
      guardedMemoryEdits: Array<{ key: string; edit: MemoryEdit }>
    }
  | {
      status: 'verification_unavailable'
      reason: GuardVerificationUnavailableReason
      allowedKeys: Set<string>
      guardedMemoryEdits: Array<{ key: string; edit: MemoryEdit }>
    }

export type ChatForgetSweepResult = {
  status: 'clean' | 'deferred' | 'swept'
  stopReason: MemoryPipelineStopReason
}

function classifyGuardError(error: unknown): GuardVerificationUnavailableReason {
  if (error instanceof MemoryGuardVerificationUnavailable) {
    switch (error.causeKind) {
      case 'vault_locked': return 'vault_locked'
      case 'guard_unreadable': return 'guards_unreadable'
      case 'guard_preempted': return 'preempted'
      case 'guard_model_unavailable': return 'model_unavailable'
      case 'guard_invalid_reply': return 'invalid_reply'
    }
  }
  if (isVaultLockedError(error)) return 'vault_locked'
  if (error instanceof MemoryPreempted) return 'preempted'
  if (error instanceof MemoryModelUnavailable) return 'model_unavailable'
  if (error instanceof InvalidMemoryReply) return 'invalid_reply'
  return 'error'
}

export function stopReasonForGuardFailure(reason: GuardVerificationUnavailableReason): MemoryPipelineStopReason {
  if (reason === 'preempted') return 'preempted'
  if (reason === 'model_unavailable') return 'unavailable'
  return 'deferred'
}

function redactAndValidateGuards(
  guards: readonly ActiveForgottenGuard[],
  redact: (text: string) => string,
): { ok: true; guards: Array<{ id: string; text: string }> } | { ok: false } {
  const out: Array<{ id: string; text: string }> = []
  for (const g of guards) {
    const text = redact(g.redactedGuardText).trim()
    const meaningful = text.replace(/\[已隐藏\]/gu, '').replace(/[\p{P}\p{S}\s]+/gu, '')
    if (!text || !meaningful) return { ok: false }
    out.push({ id: g.id, text })
  }
  return { ok: true, guards: out }
}

function targetHitsExactGuard(target: ChatGuardTarget, guardTexts: readonly string[]): boolean {
  return exactGuardIdentityMatches(target.title, guardTexts)
    || exactGuardIdentityMatches(target.entityId, guardTexts)
    || exactGuardIdentityMatches(target.publicSearchQuery, guardTexts)
    || exactGuardIdentityMatches(target.anchor, guardTexts)
}

function assertValidForgetSweepReply(
  reply: z.infer<typeof chatForgetSweepSchema>,
  submittedWatchIds: ReadonlySet<string>,
  submittedCandidateIds: ReadonlySet<string>,
  submittedExchangeIds: ReadonlySet<string>,
): void {
  for (const id of reply.matchedWatchIds) {
    if (!submittedWatchIds.has(id)) throw new InvalidMemoryReply('forget_sweep_unknown_watch_id')
  }
  for (const id of reply.matchedCandidateIds) {
    if (!submittedCandidateIds.has(id)) throw new InvalidMemoryReply('forget_sweep_unknown_candidate_id')
  }
  for (const id of reply.matchedExchangeIds) {
    if (!submittedExchangeIds.has(id)) throw new InvalidMemoryReply('forget_sweep_unknown_exchange_id')
  }
}

export async function filterWatchPlansAgainstForgetGuards(
  db: ReturnType<typeof openDatabase>,
  deps: ChatDreamDeps,
  targets: readonly ChatGuardTarget[],
  memoryEdits: readonly { key: string; edit: MemoryEdit }[],
  snapshotForgetRevision: number,
  productSessionId?: string,
  telemetry?: AttemptTelemetryBuffer,
): Promise<ForgetGuardFilterResult> {
  if (targets.length === 0 && memoryEdits.length === 0) {
    return { status: 'ok', allowedKeys: new Set(), guardedMemoryEdits: [] }
  }
  if (latestForgetRevision(db) > snapshotForgetRevision) {
    recordTelemetryDrop(telemetry, 'guard_forget_revision_stale', targets.length + memoryEdits.length)
    return { status: 'verification_unavailable', reason: 'forget_revision_stale', allowedKeys: new Set(), guardedMemoryEdits: [] }
  }
  const guards = listActiveGuardsForChatSweep(db)
  if (deps.vault.status().status === 'locked' && guards.length > 0) {
    recordTelemetryDrop(telemetry, 'guard_verification_unavailable', targets.length + memoryEdits.length)
    return { status: 'verification_unavailable', reason: 'vault_locked', allowedKeys: new Set(), guardedMemoryEdits: [] }
  }

  let validatedGuardEntries: Array<{ id: string; text: string }> = []
  if (guards.length > 0) {
    let guardCheck: { ok: true; guards: Array<{ id: string; text: string }> } | { ok: false; reason: GuardVerificationUnavailableReason }
    try {
      guardCheck = redacted(deps, (redact) => {
        const res = redactAndValidateGuards(guards, redact)
        return res.ok ? res : { ok: false as const, reason: 'guards_unreadable' as const }
      })
    } catch (error) {
      if (deps.shutdown.aborted) throw error
      recordTelemetryDrop(telemetry, 'guard_verification_unavailable', targets.length + memoryEdits.length)
      return {
        status: 'verification_unavailable',
        reason: classifyGuardError(error),
        allowedKeys: new Set(),
        guardedMemoryEdits: [],
      }
    }
    if (!guardCheck.ok) {
      recordTelemetryDrop(telemetry, 'guard_verification_unavailable', targets.length + memoryEdits.length)
      return {
        status: 'verification_unavailable',
        reason: guardCheck.reason,
        allowedKeys: new Set(),
        guardedMemoryEdits: [],
      }
    }
    validatedGuardEntries = guardCheck.guards
  }

  let guardedByKey = memoryEdits.slice()
  if (memoryEdits.length > 0) {
    try {
      const surviving = await filterGuardedEdits(db, memoryEdits.map((m) => m.edit), deps, {
        redact: (text) => redacted(deps, (r) => r(text)),
        productSessionId,
        onDrop: dropHandler(telemetry),
      })
      const survivingSet = new Set(surviving)
      guardedByKey = memoryEdits.filter((m) => survivingSet.has(m.edit))
    } catch (error) {
      if (deps.shutdown.aborted) throw error
      recordTelemetryDrop(telemetry, 'guard_verification_unavailable', memoryEdits.length)
      return {
        status: 'verification_unavailable',
        reason: classifyGuardError(error),
        allowedKeys: new Set(),
        guardedMemoryEdits: [],
      }
    }
  }

  if (targets.length === 0) {
    return { status: 'ok', allowedKeys: new Set(), guardedMemoryEdits: guardedByKey }
  }
  if (guards.length === 0) {
    return {
      status: 'ok',
      allowedKeys: new Set(targets.map((t) => t.key)),
      guardedMemoryEdits: guardedByKey,
    }
  }

  const guardTexts = guards.map((g) => g.redactedGuardText)
  const remaining = targets.filter((t) => !targetHitsExactGuard(t, guardTexts))
  if (remaining.length < targets.length) {
    recordTelemetryDrop(telemetry, 'guard_blocked_exact', targets.length - remaining.length)
  }
  if (remaining.length === 0) {
    return { status: 'ok', allowedKeys: new Set(), guardedMemoryEdits: [] }
  }

  const submittedWatches = remaining.filter((t) => t.isWatch)
  const submittedCands = remaining.filter((t) => !t.isWatch)
  const submittedWatchIds = new Set(submittedWatches.map((w) => w.key))
  const submittedCandIds = new Set(submittedCands.map((c) => c.key))

  let payload: { guards: Array<{ id: string; text: string }>; watches: unknown[]; candidates: unknown[]; exchanges: unknown[] }
  try {
    payload = redacted(deps, (redact) => ({
      guards: validatedGuardEntries,
      watches: submittedWatches.map((w) => ({
        id: w.key,
        title: redact(w.title),
        anchor: redact(w.anchor),
        ...(w.entityKind && { entityKind: w.entityKind }),
        ...(w.entityId && { entityId: redact(w.entityId) }),
        ...(w.publicSearchQuery && { publicSearchQuery: redact(w.publicSearchQuery) }),
      })),
      candidates: submittedCands.map((c) => ({
        id: c.key,
        title: redact(c.title),
        anchor: redact(c.anchor),
        ...(c.entityId && { entityId: redact(c.entityId) }),
        ...(c.publicSearchQuery && { publicSearchQuery: redact(c.publicSearchQuery) }),
      })),
      exchanges: [],
    }))
  } catch (error) {
    if (deps.shutdown.aborted) throw error
    recordTelemetryDrop(telemetry, 'guard_verification_unavailable', remaining.length + guardedByKey.length)
    return {
      status: 'verification_unavailable',
      reason: classifyGuardError(error),
      allowedKeys: new Set(),
      guardedMemoryEdits: [],
    }
  }

  let reply: z.infer<typeof chatForgetSweepSchema>
  try {
    reply = await memoryInference(
      deps,
      'hydrogen',
      chatForgetSweepPrompt,
      payload,
      chatForgetSweepSchema,
      productSessionId,
      productSessionId ? 'memory_review' : 'memory_dream',
    )
    assertValidForgetSweepReply(reply, submittedWatchIds, submittedCandIds, new Set())
  } catch (error) {
    if (deps.shutdown.aborted) throw error
    recordTelemetryDrop(telemetry, 'guard_verification_unavailable', remaining.length + guardedByKey.length)
    return {
      status: 'verification_unavailable',
      reason: classifyGuardError(error),
      allowedKeys: new Set(),
      guardedMemoryEdits: [],
    }
  }

  const blocked = new Set([...reply.matchedWatchIds, ...reply.matchedCandidateIds])
  if (blocked.size > 0) {
    recordTelemetryDrop(telemetry, 'guard_blocked_semantic', blocked.size)
  }
  const allowedKeys = new Set(remaining.filter((t) => !blocked.has(t.key)).map((t) => t.key))
  return {
    status: 'ok',
    allowedKeys,
    guardedMemoryEdits: guardedByKey.filter((m) => allowedKeys.has(m.key)),
  }
}

function notifyAfterSweep(
  db: ReturnType<typeof openDatabase>,
  deps: ChatDreamDeps,
  anyPrivacyChanged: boolean,
): void {
  if (anyPrivacyChanged) {
    deps.onPrivacyChanged?.()
    deps.publishMemory?.(readMemory(db))
  }
  deps.onAmbientChanged?.()
}

export async function sweepForgottenChatRadarDetailed(
  db: ReturnType<typeof openDatabase>,
  deps: ChatDreamDeps,
): Promise<ChatForgetSweepResult> {
  const emitOnce = createEmitOnce(deps.memoryPipelineObserver)
  if (!chatDreamRadarSchemaAvailable(db) || !hasPendingChatForgetSweep(db)) {
    emitOnce({
      stage: 'chat_forget_sweep',
      outcome: 'skipped',
      reason: !chatDreamRadarSchemaAvailable(db) ? 'schema_unavailable' : 'clean',
      stopReason: 'done',
      timestampMs: deps.now(),
    })
    return { status: 'clean', stopReason: 'done' }
  }

  const committedDrops: DropReasonCounts = {}
  let committedMatches = 0
  let anyCommitted = false
  let anyPrivacyChanged = false

  const emitDeferred = (reason: string, stopReason: MemoryPipelineStopReason) => {
    emitOnce({
      stage: 'chat_forget_sweep',
      outcome: 'deferred',
      reason,
      stopReason,
      ...(committedMatches > 0 && { appliedCount: committedMatches }),
      drops: compactDrops(committedDrops),
      timestampMs: deps.now(),
    })
  }

  try {
    for (let batchIdx = 0; !deps.shutdown.aborted; batchIdx++) {
      const pending = readPendingChatForgetSweep(db)
      if (!pending) break

      const batchWatches = batchIdx === 0 ? pending.watches : []
      const batchCandidates = batchIdx === 0 ? pending.candidates : []
      const batchDismissals = batchIdx === 0 ? pending.dismissals : []
      const batchObservations = batchIdx === 0 ? pending.observations : []
      const batchExchanges = pending.exchanges

      if (
        batchWatches.length === 0
        && batchCandidates.length === 0
        && batchDismissals.length === 0
        && batchObservations.length === 0
        && batchExchanges.length === 0
      ) {
        break
      }

      const batchDrops: DropReasonCounts = {}

      if (deps.vault.status().status === 'locked') {
        emitDeferred('vault_locked', 'deferred')
        if (anyCommitted) notifyAfterSweep(db, deps, anyPrivacyChanged)
        return { status: 'deferred', stopReason: 'deferred' }
      }

      const guards = listActiveGuardsForChatSweep(db)
      if (guards.length === 0) {
        const safeWatches = batchWatches.filter((w) => w.guardCheckedForgetRevision >= pending.lockedForgetRevision)
        const safeCandidates = batchCandidates.filter((c) => c.guardCheckedForgetRevision >= pending.lockedForgetRevision)
        const safeObservations = batchObservations.filter((o) => o.guardCheckedForgetRevision >= pending.lockedForgetRevision)
        const recallSafe = pending.lockedForgetRevision === 0 || pending.recallSweepRevision >= pending.lockedForgetRevision
        const hasCertifiable = safeWatches.length > 0
          || safeCandidates.length > 0
          || safeObservations.length > 0
          || (recallSafe && batchExchanges.length > 0)
        const committed = commitChatForgetSweep(db, {
          expectedForgetRevision: pending.forgetRevision,
          matchedWatchIds: [],
          matchedCandidateIds: [],
          matchedExchangeIds: [],
          matchedObservationIds: [],
          checkedWatchIds: safeWatches.map((w) => w.id),
          checkedCandidateIds: safeCandidates.map((c) => c.id),
          checkedObservationIds: safeObservations.map((o) => o.id),
          checkedExchanges: recallSafe,
          hasMoreExchanges: recallSafe && pending.hasMoreExchanges,
          nextExchangeCursorOrder: recallSafe ? batchExchanges.at(-1)?.settledOrder : undefined,
          forgetEventAtMs: pending.forgetEventAtMs,
          now: deps.now(),
        })
        if (committed.status !== 'applied') {
          emitDeferred('stale', 'deferred')
          if (anyCommitted) notifyAfterSweep(db, deps, anyPrivacyChanged)
          return { status: 'deferred', stopReason: 'deferred' }
        }
        mergeDropCounts(committedDrops, batchDrops)
        if (hasCertifiable || committed.privacyChanged) {
          anyCommitted = true
        }
        anyPrivacyChanged ||= committed.privacyChanged
        if (!recallSafe || !pending.hasMoreExchanges) break
        continue
      }

      let validatedGuards: { ok: true; guards: Array<{ id: string; text: string }> } | { ok: false }
      try {
        validatedGuards = redacted(deps, (redact) => redactAndValidateGuards(guards, redact))
      } catch (error) {
        if (isVaultLockedError(error)) {
          emitDeferred('vault_locked', 'deferred')
          if (anyCommitted) notifyAfterSweep(db, deps, anyPrivacyChanged)
          return { status: 'deferred', stopReason: 'deferred' }
        }
        throw error
      }
      if (!validatedGuards.ok) {
        emitDeferred('guard_verification_unavailable', 'deferred')
        if (anyCommitted) notifyAfterSweep(db, deps, anyPrivacyChanged)
        return { status: 'deferred', stopReason: 'deferred' }
      }

      const highestGuardRev = guards.reduce((max, g) => Math.max(max, g.forgetRevision), 0)
      const hasNewGuardsToSweep = highestGuardRev > pending.lastSweepRevision || pending.lastSweepRevision < pending.forgetRevision
      const activeWatches = batchWatches.filter((w) =>
        w.guardCheckedForgetRevision >= pending.lockedForgetRevision || hasNewGuardsToSweep,
      )
      const activeCandidates = batchCandidates.filter((c) =>
        c.guardCheckedForgetRevision >= pending.lockedForgetRevision || hasNewGuardsToSweep,
      )
      const activeObservations = batchObservations.filter((o) =>
        o.guardCheckedForgetRevision >= pending.lockedForgetRevision || hasNewGuardsToSweep,
      )
      const activeDismissals = hasNewGuardsToSweep ? batchDismissals : []
      const recallActive = pending.lockedForgetRevision === 0
        || pending.recallSweepRevision >= pending.lockedForgetRevision
        || hasNewGuardsToSweep
      const activeExchanges = recallActive ? batchExchanges : []

      if (
        activeWatches.length === 0
        && activeCandidates.length === 0
        && activeDismissals.length === 0
        && activeObservations.length === 0
        && activeExchanges.length === 0
      ) {
        break
      }

      const guardTexts = guards.map((g) => g.redactedGuardText)
      const directWatchMatches = new Set(
        activeWatches
          .filter((w) => exactGuardIdentityMatches(w.title, guardTexts) || exactGuardIdentityMatches(w.entityId, guardTexts)
            || exactGuardIdentityMatches(w.publicSearchQuery, guardTexts) || exactGuardIdentityMatches(w.anchor, guardTexts))
          .map((w) => w.id),
      )
      const directCandMatches = new Set(
        activeCandidates
          .filter((c) => exactGuardIdentityMatches(c.title, guardTexts) || exactGuardIdentityMatches(c.entityId, guardTexts)
            || exactGuardIdentityMatches(c.publicSearchQuery, guardTexts) || exactGuardIdentityMatches(c.anchor, guardTexts))
          .map((c) => c.id),
      )
      const directDismissMatches = new Set(
        activeDismissals
          .filter((d) => exactGuardIdentityMatches(d.fingerprint, guardTexts)
            || exactGuardIdentityMatches(d.entityKey, guardTexts)
            || exactGuardIdentityMatches(d.titleHint, guardTexts))
          .map((d) => `dismiss:${d.id}`),
      )
      const directExchangeMatches = new Set(
        activeExchanges
          .filter((e) => exactGuardIdentityMatches(e.userExcerpt, guardTexts) || exactGuardIdentityMatches(e.assistantExcerpt, guardTexts))
          .map((e) => e.userMessageId),
      )

      const directExactCount =
        directWatchMatches.size + directCandMatches.size + directDismissMatches.size + directExchangeMatches.size
      if (directExactCount > 0) {
        recordDropToCounts(batchDrops, 'guard_blocked_exact', directExactCount)
      }

      const uncheckedWatches = activeWatches.filter((w) => !directWatchMatches.has(w.id))
      const uncheckedCandidates = activeCandidates.filter((c) => !directCandMatches.has(c.id))
      const uncheckedDismissals = activeDismissals.filter((d) => !directDismissMatches.has(`dismiss:${d.id}`))
      const uncheckedExchanges = activeExchanges.filter((e) => !directExchangeMatches.has(e.userMessageId))

      let modelWatchMatches: string[] = []
      let modelCandMatches: string[] = []
      let modelExchangeMatches: string[] = []
      if (
        uncheckedWatches.length > 0
        || uncheckedCandidates.length > 0
        || uncheckedDismissals.length > 0
        || uncheckedExchanges.length > 0
      ) {
        const submittedWatchIds = new Set(uncheckedWatches.map((w) => w.id))
        const submittedCandIds = new Set([
          ...uncheckedCandidates.map((c) => c.id),
          ...uncheckedDismissals.map((d) => `dismiss:${d.id}`),
        ])
        const submittedExchangeIds = new Set(uncheckedExchanges.map((e) => e.userMessageId))

        let payload: Record<string, unknown>
        try {
          payload = redacted(deps, (redact) => ({
            guards: validatedGuards.guards,
            watches: uncheckedWatches.map((w) => ({
              id: w.id,
              title: redact(w.title),
              anchor: redact(w.anchor),
              entityKind: w.entityKind,
              entityId: redact(w.entityId),
              ...(w.publicSearchQuery && { publicSearchQuery: redact(w.publicSearchQuery) }),
            })),
            candidates: [
              ...uncheckedCandidates.map((c) => ({
                id: c.id,
                title: redact(c.title),
                anchor: redact(c.anchor),
                ...(c.entityId && { entityId: redact(c.entityId) }),
                ...(c.publicSearchQuery && { publicSearchQuery: redact(c.publicSearchQuery) }),
              })),
              ...uncheckedDismissals.map((d) => ({
                id: `dismiss:${d.id}`,
                title: redact(d.titleHint || d.fingerprint),
                anchor: 'Previously dismissed Radar watch',
                ...(d.entityKey && { entityId: redact(d.entityKey) }),
                publicSearchQuery: redact(d.fingerprint),
              })),
            ],
            exchanges: uncheckedExchanges.map((e) => ({
              id: e.userMessageId,
              user: limitBytes(redact(e.userExcerpt), 600),
              assistant: limitBytes(redact(e.assistantExcerpt), 600),
            })),
          }))
        } catch (error) {
          if (isVaultLockedError(error)) {
            emitDeferred('vault_locked', 'deferred')
            if (anyCommitted) notifyAfterSweep(db, deps, anyPrivacyChanged)
            return { status: 'deferred', stopReason: 'deferred' }
          }
          throw error
        }

        let reply: z.infer<typeof chatForgetSweepSchema>
        try {
          reply = await memoryInference(
            deps,
            'hydrogen',
            chatForgetSweepPrompt,
            payload,
            chatForgetSweepSchema,
            undefined,
            'memory_dream',
          )
          assertValidForgetSweepReply(reply, submittedWatchIds, submittedCandIds, submittedExchangeIds)
        } catch (error) {
          if (error instanceof MemoryGuardVerificationUnavailable) {
            const reason = classifyGuardError(error)
            const stopReason = stopReasonForGuardFailure(reason)
            emitDeferred(reason, stopReason)
            if (anyCommitted) notifyAfterSweep(db, deps, anyPrivacyChanged)
            return { status: 'deferred', stopReason }
          }
          if (error instanceof MemoryPreempted) {
            emitDeferred('preempted', 'preempted')
            if (anyCommitted) notifyAfterSweep(db, deps, anyPrivacyChanged)
            return { status: 'deferred', stopReason: 'preempted' }
          }
          if (error instanceof MemoryModelUnavailable) {
            emitDeferred('model_unavailable', 'unavailable')
            if (anyCommitted) notifyAfterSweep(db, deps, anyPrivacyChanged)
            return { status: 'deferred', stopReason: 'unavailable' }
          }
          if (error instanceof InvalidMemoryReply) {
            emitDeferred('invalid_reply', 'deferred')
            if (anyCommitted) notifyAfterSweep(db, deps, anyPrivacyChanged)
            return { status: 'deferred', stopReason: 'deferred' }
          }
          throw error
        }
        modelWatchMatches = reply.matchedWatchIds
        modelCandMatches = reply.matchedCandidateIds
        modelExchangeMatches = reply.matchedExchangeIds
        const modelMatchCount =
          modelWatchMatches.length + modelCandMatches.length + modelExchangeMatches.length
        if (modelMatchCount > 0) {
          recordDropToCounts(batchDrops, 'guard_blocked_semantic', modelMatchCount)
        }
      }

      let matchedObservationIds: string[] = []
      if (activeObservations.length > 0) {
        try {
          const obsCheck = await checkTextsAgainstForgottenGuards(
            db,
            activeObservations.map((o) => {
              const scope = stripDeferredBudgetMarker(o.scopeNote)
              return {
                id: o.id,
                bucket: o.bucket,
                text: o.draftFact,
                ...(scope ? { extraTexts: [scope] } : {}),
              }
            }),
            deps,
            {
              redact: (t) => redacted(deps, (r) => r(t)),
              onDrop: (reason, count) => recordDropToCounts(batchDrops, reason, count),
            },
          )
          matchedObservationIds = [...obsCheck.blockedIds]
        } catch (error) {
          if (
            error instanceof MemoryGuardVerificationUnavailable
            || error instanceof MemoryPreempted
            || error instanceof MemoryModelUnavailable
            || error instanceof InvalidMemoryReply
            || isVaultLockedError(error)
          ) {
            const reason = classifyGuardError(error)
            const stopReason = stopReasonForGuardFailure(reason)
            emitDeferred(reason, stopReason)
            if (anyCommitted) notifyAfterSweep(db, deps, anyPrivacyChanged)
            return { status: 'deferred', stopReason }
          }
          throw error
        }
      }

      const matchedWatchIds = [...new Set([...directWatchMatches, ...modelWatchMatches])]
      const matchedCandidateIds = [...new Set([...directCandMatches, ...directDismissMatches, ...modelCandMatches])]
      const matchedExchangeIds = [...new Set([...directExchangeMatches, ...modelExchangeMatches])]
      const committed = commitChatForgetSweep(db, {
        expectedForgetRevision: pending.forgetRevision,
        matchedWatchIds,
        matchedCandidateIds,
        matchedExchangeIds,
        matchedObservationIds,
        checkedWatchIds: activeWatches.map((w) => w.id),
        checkedCandidateIds: activeCandidates.map((c) => c.id),
        checkedObservationIds: activeObservations.map((o) => o.id),
        checkedExchanges: recallActive,
        hasMoreExchanges: recallActive && pending.hasMoreExchanges,
        nextExchangeCursorOrder: recallActive ? batchExchanges.at(-1)?.settledOrder : undefined,
        forgetEventAtMs: pending.forgetEventAtMs,
        now: deps.now(),
      })
      if (committed.status !== 'applied') {
        emitDeferred('stale', 'deferred')
        if (anyCommitted) notifyAfterSweep(db, deps, anyPrivacyChanged)
        return { status: 'deferred', stopReason: 'deferred' }
      }
      mergeDropCounts(committedDrops, batchDrops)
      committedMatches += matchedWatchIds.length + matchedCandidateIds.length + matchedExchangeIds.length + matchedObservationIds.length
      anyCommitted = true
      anyPrivacyChanged ||= committed.privacyChanged
      if (!recallActive || !pending.hasMoreExchanges) break
    }

    if (deps.shutdown.aborted && !anyCommitted) {
      emitDeferred('aborted', 'shutdown')
      return { status: 'deferred', stopReason: 'shutdown' }
    }
    if (!anyCommitted) {
      emitOnce({
        stage: 'chat_forget_sweep',
        outcome: 'skipped',
        reason: 'clean',
        stopReason: 'done',
        timestampMs: deps.now(),
      })
      return { status: 'clean', stopReason: 'done' }
    }
    emitOnce({
      stage: 'chat_forget_sweep',
      outcome: 'committed',
      stopReason: 'done',
      appliedCount: committedMatches,
      drops: compactDrops(committedDrops),
      timestampMs: deps.now(),
    })
    notifyAfterSweep(db, deps, anyPrivacyChanged)
    return { status: 'swept', stopReason: 'done' }
  } catch (error) {
    emitOnce({
      stage: 'chat_forget_sweep',
      outcome: 'error',
      reason: 'error',
      ...(committedMatches > 0 && { appliedCount: committedMatches }),
      drops: compactDrops(committedDrops),
      timestampMs: deps.now(),
    })
    throw error
  }
}

export async function sweepForgottenChatRadar(
  db: ReturnType<typeof openDatabase>,
  deps: ChatDreamDeps,
): Promise<'clean' | 'deferred' | 'swept'> {
  const result = await sweepForgottenChatRadarDetailed(db, deps)
  return result.status
}
