import type { DatabaseSync } from 'node:sqlite'
import type { MemoryItem } from '@hachimi/protocol'
import type { MemoryTier, TieredMemoryBudgets } from '../memory-format.ts'
import {
  createAttemptTelemetryBuffer,
  dropHandler,
  mergeAttemptTelemetryBuffer,
  recordMemoriesReinforced,
  recordTelemetryDrop,
} from '../memory-pipeline-telemetry.ts'
import type { AttemptTelemetryBuffer } from '../memory-pipeline-telemetry.ts'
import { formatSemanticCalendarDate } from '../observability-types.ts'
import { limitBytesHeadTail } from './context-text.ts'
import { transaction } from './database.ts'
import { isMessageWhollyForgotten, latestForgetRevision } from './memory-forget-chain.ts'
import { readTieredMemory } from './memory-items.ts'
import {
  clearMemoryPressureReliefNeeded,
  coreMemoryPressure,
  isMemoryPressureReliefNeeded,
  preserveBudgetBlockedAddsInTx,
} from './memory-tier-helpers.ts'
import type { DeferredBudgetAddCandidate } from './memory-tier-helpers.ts'
import {
  applyObservationCommitOps,
  expireStaleMemoryObservations,
  listVisibleMemoryObservations,
  maxVisibleObservationsForNeon,
  verifyObservationPromotionsBeforeNonForgetEdits,
} from './memory-observations.ts'
import type { MemoryObservationRecord, ObservationCommitOp, ObservationPromoteSnapshot } from './memory-observations.ts'
import { readState, saveState } from './runtime-state.ts'
import { applyMemoryEdits } from './memory-write.ts'
import type { BeforeNonForgetEditsContext, MemoryEdit } from './memory-write.ts'

export const memoryPressureRatio = 0.85
export const maxDreamHumanBytes = 8 * 1024

const corpusLimit = 24 * 1024
const lastRun = 'memory_dream_last_run_at_ms'
const lease = 'memory_dream_lease_token'
const expires = 'memory_dream_lease_until_ms'
const reviewed = `FROM memory_review_watermarks w JOIN messages m ON m.session_id=w.session_id
  AND m.seq>w.dreamed_through_seq AND m.seq<=w.reviewed_through_seq
  JOIN memory_distillation q ON q.source_user_message_id=m.id`

export function dreamDue(db: DatabaseSync, now: number) {
  const budgets = readTieredMemory(db).budgets
  const memoryPressure = Boolean(budgets && budgets.memory.usedBytes >= budgets.memory.limitBytes * memoryPressureRatio)
  const corePressure = Boolean(
    budgets && (
      budgets.user.usedBytes >= budgets.user.limitBytes * memoryPressureRatio
      || memoryPressure
    ),
  )
  const pressureRelief = isMemoryPressureReliefNeeded(db) && memoryPressure
  const cooldownMs = pressureRelief ? 900_000 : 86_400_000
  const last = readState(db, lastRun)
  if (last && now - Number(last) < cooldownMs) return false
  const activity = db.prepare("SELECT max(created_at_ms) AS at FROM messages WHERE role='user'").get()
  if (now - Number(activity?.at) < 900_000) return false
  if (pressureRelief) return true
  const counts = db.prepare('SELECT count(*) AS messages,count(DISTINCT m.session_id) AS sessions ' + reviewed).get()!
  return Number(counts.messages) >= 15 || Number(counts.sessions) >= 3 || corePressure
}

export function hasDreamPendingCorpus(db: DatabaseSync): boolean {
  return Boolean(db.prepare('SELECT 1 ' + reviewed + ' LIMIT 1').get())
}

type Group = { session: string; title: string | null; cwd: string | null; fromSeq: number; toSeq: number
  messages: { id: string; date: string; human: string }[] }
function dreamCorpus(db: DatabaseSync, semanticTimeZone?: string) {
  // Read one human per session per pass so a single busy thread cannot crowd out the others.
  const rows = db.prepare(`SELECT w.session_id AS session,t.title,t.cwd,w.dreamed_through_seq AS fromSeq
    FROM memory_review_watermarks w LEFT JOIN task_threads t ON t.session_id=w.session_id
    WHERE w.reviewed_through_seq>w.dreamed_through_seq ORDER BY w.last_dreamed_at_ms,w.session_id`).all() as Pick<Group, 'session' | 'title' | 'cwd' | 'fromSeq'>[]
  const groups: Group[] = rows.map(row => ({ ...row, toSeq: row.fromSeq, messages: [] }))
  const next = db.prepare('SELECT m.id,m.seq,m.text,m.created_at_ms ' + reviewed + ' WHERE w.session_id=? AND m.seq>? ORDER BY m.seq LIMIT 1')
  let available = groups
  let remaining = corpusLimit
  while (available.length) {
    const more: Group[] = []
    for (const group of available) {
      const row = next.get(group.session, group.toSeq)
      if (!row) continue
      const messageId = String(row.id)
      const text = String(row.text)
      if (isMessageWhollyForgotten(db, messageId, text)) {
        group.toSeq = Number(row.seq)
        more.push(group)
        continue
      }
      const message = { id: messageId, date: formatSemanticCalendarDate(Number(row.created_at_ms), semanticTimeZone), human: text }
      const budgetedHuman = limitBytesHeadTail(text, maxDreamHumanBytes, 0.5)
      const preview = budgetedHuman === text ? message : { ...message, human: budgetedHuman }
      const cost = Buffer.byteLength(JSON.stringify(preview)) + (group.messages.length ? 1 : Buffer.byteLength(JSON.stringify(group)))
      // An indivisible oversized first message gets its own pass; never advance past unseen text.
      if (cost > remaining && remaining !== corpusLimit) continue
      group.messages.push(message)
      group.toSeq = Number(row.seq)
      remaining -= cost
      more.push(group)
    }
    available = remaining > 0 ? more : []
  }
  return groups.filter(g => g.toSeq > g.fromSeq)
}

export function claimDream(db: DatabaseSync, now: number, semanticTimeZone?: string) {
  return transaction(db, () => {
    if (Number(readState(db, expires)) > now) return
    const memory = readTieredMemory(db)
    // Over-budget historical stores first need the chunked migration in the same lane.
    if (
      memory.budgets
      && (
        memory.budgets.user.usedBytes > memory.budgets.user.limitBytes
        || memory.budgets.memory.usedBytes > memory.budgets.memory.limitBytes
      )
    ) return
    expireStaleMemoryObservations(db, now)
    const token = Number(readState(db, lease) ?? 0) + 1
    saveState(db, lease, String(token))
    saveState(db, expires, String(now + 5 * 60_000))
    return {
      memory,
      forgetRevision: latestForgetRevision(db),
      groups: dreamCorpus(db, semanticTimeZone),
      provisionalObservations: listVisibleMemoryObservations(db, now, { limit: maxVisibleObservationsForNeon }),
      token,
    }
  })
}
export function releaseDream(db: DatabaseSync, token: number) {
  db.prepare('UPDATE kv_state SET value=? WHERE key=? AND (SELECT value FROM kv_state WHERE key=?)=?')
    .run('0', expires, lease, String(token))
}

function bindDreamSources(
  edits: readonly MemoryEdit[],
  validIds: ReadonlySet<string>,
  telemetry?: AttemptTelemetryBuffer,
): MemoryEdit[] {
  return edits.flatMap((edit): MemoryEdit[] => {
    if (edit.op !== 'add' && edit.op !== 'replace' && edit.op !== 'reinforce') return [edit]
    if (edit.trustedFullSources) return [edit]
    const rawNonEmpty = [...new Set([
      ...(edit.rawSourceMessageIds ?? []),
      ...(edit.sourceMessageIds ?? []),
    ].map(id => id.trim()).filter(Boolean))]
    if (edit.op === 'reinforce') {
      const valid = [...new Set(edit.sourceMessageIds.map(id => id.trim()).filter(id => validIds.has(id)))]
      if (!valid.length) {
        recordTelemetryDrop(telemetry, 'review_invalid_source_ids')
        return []
      }
      return [{
        ...edit,
        sourceMessageIds: valid,
        ...(rawNonEmpty.length > 0 && { rawSourceMessageIds: rawNonEmpty }),
      }]
    }
    if (edit.sourceMessageIds?.length) {
      const valid = [...new Set(edit.sourceMessageIds.map(id => id.trim()).filter(id => validIds.has(id)))]
      if (!valid.length) {
        recordTelemetryDrop(telemetry, 'review_invalid_source_ids')
        return []
      }
      return [{
        ...edit,
        sourceMessageIds: valid,
        ...(rawNonEmpty.length > 0 && { rawSourceMessageIds: rawNonEmpty }),
        relearnOverride: undefined,
      }]
    }
    return [{
      ...edit,
      sourceMessageIds: [] as string[],
      ...(rawNonEmpty.length > 0 && { rawSourceMessageIds: rawNonEmpty }),
      relearnOverride: undefined,
    }]
  })
}

function synthesizeDreamPromoteSnapshots(
  observationOps: readonly ObservationCommitOp[],
  provisionalObservations: readonly MemoryObservationRecord[] | undefined,
  provided?: ReadonlyMap<string, ObservationPromoteSnapshot>,
): ReadonlyMap<string, ObservationPromoteSnapshot> {
  if (provided) return provided
  const promoteOps = observationOps.filter((op): op is Extract<ObservationCommitOp, { op: 'promote' }> => op.op === 'promote')
  if (!promoteOps.length) return new Map()
  const obsById = new Map((provisionalObservations ?? []).map(o => [o.id, o]))
  const map = new Map<string, ObservationPromoteSnapshot>()
  for (const op of promoteOps) {
    const obs = obsById.get(op.observationId)
    if (!obs) {
      map.set(op.memoryOperationId, {
        observationId: op.observationId,
        expectedDraftFact: '',
        expectedScopeNote: null,
        expectedUpdatedAtMs: -1,
        newSourceMessageIds: op.combinedSourceMessageIds,
        rawNewSourceMessageIds: op.rawSourceMessageIds,
      })
      continue
    }
    const obsSources = new Set(obs.sourceMessageIds)
    map.set(op.memoryOperationId, {
      observationId: obs.id,
      expectedDraftFact: obs.draftFact,
      expectedScopeNote: obs.scopeNote,
      expectedUpdatedAtMs: obs.updatedAtMs,
      newSourceMessageIds: op.combinedSourceMessageIds.filter(id => !obsSources.has(id)),
      rawNewSourceMessageIds: op.rawSourceMessageIds.filter(id => !obsSources.has(id)),
    })
  }
  return map
}

export type DreamSnapshot = Omit<NonNullable<ReturnType<typeof claimDream>>, 'provisionalObservations' | 'memory'> & {
  memory: Omit<NonNullable<ReturnType<typeof claimDream>>['memory'], 'items' | 'budgets'> & {
    items: Array<MemoryItem & { tier?: MemoryTier }>
    budgets?: {
      user: { usedBytes: number; limitBytes: number }
      memory: { usedBytes: number; limitBytes: number }
      archival?: TieredMemoryBudgets['archival']
    }
  }
  provisionalObservations?: MemoryObservationRecord[]
}

export function commitDream(
  db: DatabaseSync,
  snapshot: DreamSnapshot,
  edits: readonly MemoryEdit[],
  now: number,
  redact: (text: string) => string,
  telemetry?: AttemptTelemetryBuffer,
  options?: {
    observationOps?: readonly ObservationCommitOp[]
    promoteSnapshots?: ReadonlyMap<string, ObservationPromoteSnapshot>
    semanticTimeZone?: string
  },
) {
  const validIds = new Set(snapshot.groups.flatMap(group => group.messages.map(m => m.id)))
  const txBuffer = createAttemptTelemetryBuffer()
  const boundEdits = bindDreamSources(edits, validIds, txBuffer)
  return transaction(db, () => {
    if (Number(readState(db, lease)) !== snapshot.token || Number(readState(db, expires)) <= now) return 'lost'
    if (boundEdits.some(e => e.op === 'forget')) throw new Error('dream_forget_forbidden')
    const observationOps = options?.observationOps ?? []
    const promoteSnapshots = synthesizeDreamPromoteSnapshots(observationOps, snapshot.provisionalObservations, options?.promoteSnapshots)
    const cancelledObsIds = new Set<string>()
    let sameBatchDigests = new Set<string>()
    let sameBatchForgottenMsgs = new Set<string>()
    const needsBeforeHook = observationOps.length > 0 || promoteSnapshots.size > 0
    const beforeNonForgetEdits = needsBeforeHook
      ? (ctx: BeforeNonForgetEditsContext) => {
          sameBatchDigests = ctx.sameBatchForgetDigests
          sameBatchForgottenMsgs = ctx.sameBatchForgottenMessageIds
          const cas = verifyObservationPromotionsBeforeNonForgetEdits(db, {
            nonForgetEdits: ctx.nonForgetEdits,
            promoteSnapshots,
            forgetFence: ctx.forgetFence,
            sameBatchForgetDigests: ctx.sameBatchForgetDigests,
            sameBatchForgottenMessageIds: ctx.sameBatchForgottenMessageIds,
            now,
            redact,
            semanticTimeZone: options?.semanticTimeZone,
          })
          for (const id of cas.cancelledObservationIds) cancelledObsIds.add(id)
          return {
            applied: 0,
            cancelledOperationIds: cas.cancelledOperationIds,
            cancelledReasons: cas.cancelledReasons,
            updatedEdits: cas.updatedEdits,
          }
        }
      : undefined
    const beforeCoreUsed = coreMemoryPressure(readTieredMemory(db).items).usedBytes
    const result = applyMemoryEdits(db, boundEdits, {
      snapshotRevision: snapshot.memory.revision,
      guardForgetRevision: snapshot.forgetRevision,
      now,
      redact,
      author: { kind: 'dream' },
      allowDemoteToArchival: true,
      onDrop: dropHandler(txBuffer),
      ...(beforeNonForgetEdits && { beforeNonForgetEdits }),
    })
    if (result.status === 'forgotten') return 'retry'
    if (observationOps.length > 0) {
      applyObservationCommitOps(db, {
        ops: observationOps,
        dispositions: result.dispositions,
        visibleObservationIds: new Set((snapshot.provisionalObservations ?? []).map(o => o.id)),
        cancelledObservationIds: cancelledObsIds,
        snapshotForgetRevision: snapshot.forgetRevision,
        sameBatchForgottenMessageIds: sameBatchForgottenMsgs,
        sameBatchForgetDigests: sameBatchDigests,
        now,
        redact,
        semanticTimeZone: options?.semanticTimeZone,
        telemetry: txBuffer,
      })
    }
    const blockedAdds: DeferredBudgetAddCandidate[] = []
    for (let i = 0; i < boundEdits.length; i++) {
      const edit = boundEdits[i]!
      const disp = result.dispositions[i]
      if (
        edit.op === 'add'
        && disp?.status === 'budget_exceeded'
        && !edit.operationId?.startsWith('obs_promote:')
      ) {
        blockedAdds.push({
          operationId: disp.operationId,
          origin: 'dream',
          category: edit.category ?? (edit.bucket === 'user' ? 'preference' : 'ongoing_fact'),
          bucket: edit.bucket,
          content: edit.content,
          sourceMessageIds: edit.sourceMessageIds ?? [],
          rawSourceMessageIds: edit.rawSourceMessageIds ?? edit.sourceMessageIds ?? [],
        })
      }
    }
    if (blockedAdds.length > 0) {
      preserveBudgetBlockedAddsInTx(db, {
        candidates: blockedAdds,
        forgetRevision: snapshot.forgetRevision,
        now,
        redact,
        sameBatchForgottenMessageIds: sameBatchForgottenMsgs,
        sameBatchForgetDigests: sameBatchDigests,
        semanticTimeZone: options?.semanticTimeZone,
        telemetry: txBuffer,
      })
    }
    const afterPressure = coreMemoryPressure(readTieredMemory(db).items)
    const hadMemoryBudgetExceeded = result.dispositions.some(
      d => d.status === 'budget_exceeded' && d.resultingBucket === 'memory',
    )
    if (!hadMemoryBudgetExceeded && !afterPressure.pressured && (afterPressure.usedBytes <= beforeCoreUsed || !isMemoryPressureReliefNeeded(db))) {
      clearMemoryPressureReliefNeeded(db)
    }
    const advance = db.prepare(`UPDATE memory_review_watermarks SET dreamed_through_seq=?,last_dreamed_at_ms=?
      WHERE session_id=? AND dreamed_through_seq=? AND reviewed_through_seq>=?`)
    let advanced = 0
    for (const g of snapshot.groups) {
      const res = advance.run(g.toSeq, now, g.session, g.fromSeq, g.toSeq)
      if (!res.changes) throw new Error('memory_dream_watermark_conflict')
      if (Number(res.changes) > 0) advanced++
    }
    txBuffer.watermarksAdvanced = advanced
    if (result.reinforced > 0) recordMemoriesReinforced(txBuffer, result.reinforced)
    saveState(db, lastRun, String(now))
    if (telemetry) mergeAttemptTelemetryBuffer(telemetry, txBuffer)
    return result.applied
  })
}
