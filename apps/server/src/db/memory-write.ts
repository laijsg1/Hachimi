import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { MemoryCategory, MemoryItem } from '@hachimi/protocol'
import { memoryBucket } from '../memory-format.ts'
import type { MemoryBucket, MemoryTier } from '../memory-format.ts'
import { recordMemoriesReinforced } from '../memory-pipeline-telemetry.ts'
import type { AttemptTelemetryBuffer, MemoryPipelineDropReason } from '../memory-pipeline-telemetry.ts'
import { cascadeForgetChatRadarSync, collectForgetChainItemIds, collectSourceMessageIdsForItems, exactGuardIdentityMatches } from './chat-dream-forget.ts'
import { isMessageForgottenOrSuppressedSql } from './context-suppression.ts'
import { transaction } from './database.ts'
import { nextMemoryRevision } from './memory-items.ts'
import {
  checkPostTxTierBudgets,
  collectCleanInheritedParentSources,
  coreMemoryPressure,
  isTierOnlyTransition,
  markMemoryPressureReliefNeeded,
  resolveEditTier,
} from './memory-tier-helpers.ts'
import { memoryTiersSchemaAvailable } from './migration-memory-tiers.ts'
import { readState, saveState } from './runtime-state.ts'
import {
  activeGuardsByIds, activeGuardsForDigest, buildForgottenGuardText, clearForgottenGuards,
  collectForgetChainContents, forgetMemoryChain, hasLegacyForgottenDigest, isMessageWhollyForgotten,
  latestForgetRevision, memoryContentDigest, redactMemoryBase,
} from './memory-forget-chain.ts'

type NewFact = {
  bucket: MemoryBucket
  category?: MemoryCategory
  factKey?: string
  content: string
  tier?: MemoryTier
  sourceMessageIds?: readonly string[]
  rawSourceMessageIds?: readonly string[]
  relearnOverride?: boolean
  trustedFullSources?: boolean
}
export type MemoryEdit =
  | ({ op: 'add'; operationId?: string; targets?: readonly string[] } & NewFact)
  | ({ op: 'replace'; operationId?: string; targets: readonly string[] } & NewFact)
  | {
      op: 'reinforce'
      operationId?: string
      bucket: MemoryBucket
      targets: readonly string[]
      sourceMessageIds: readonly string[]
      rawSourceMessageIds?: readonly string[]
      trustedFullSources?: boolean
    }
  | { op: 'retire' | 'forget'; operationId?: string; bucket: MemoryBucket; targets: readonly string[] }

export type MemoryAuthor = {
  kind: NonNullable<MemoryItem['authorKind']>; scope?: string; deliveryId?: number; turnId?: string; toolCallId?: string
  sessionId?: string; sourceMessageId?: string; sourceMessageIds?: readonly string[]
}
export type MemoryWriteDispositionStatus =
  | 'applied'
  | 'reinforced'
  | 'duplicate'
  | 'stale_target'
  | 'budget_exceeded'
  | 'guard_blocked'
  | 'invalid_evidence'

export type MemoryWriteDuplicateKind =
  | 'exact_content'
  | 'fact_key_conflict'
  | 'already_linked'

export type MemoryWriteDisposition = {
  operationId: string
  op: MemoryEdit['op']
  status: MemoryWriteDispositionStatus
  itemId?: string
  handle?: string
  resultingBucket?: MemoryBucket
  resultingTier?: MemoryTier
  tierOnlyTransition?: boolean
  duplicateKind?: MemoryWriteDuplicateKind
  reinforcedSourceCount?: number
  dropReason?: MemoryPipelineDropReason
}

export type BeforeForgetCascadeContext = {
  revision: number
  forgetFence: number
  snapshotRevision: number
  sameBatchForgetDigests: Set<string>
  sameBatchForgottenMessageIds: Set<string>
}

export type BeforeForgetCascadeResult = {
  applied: number
  forgottenItemIds: string[]
  forgottenMessageIds: string[]
  guardTexts: string[]
  skipTextGuard?: boolean
}

export type BeforeNonForgetEditsContext = {
  revision: number
  forgetFence: number
  snapshotRevision: number
  sameBatchForgetDigests: Set<string>
  sameBatchForgottenMessageIds: Set<string>
  sameBatchGuardTexts: readonly string[]
  nonForgetEdits: ReadonlyArray<{
    edit: MemoryEdit
    origIndex: number
    operationId: string
  }>
}

export type BeforeNonForgetEditsResult = {
  applied: number
  cancelledOperationIds?: ReadonlySet<string>
  cancelledReasons?: ReadonlyMap<string, {
    status: 'stale_target' | 'guard_blocked' | 'invalid_evidence'
    dropReason: MemoryPipelineDropReason
  }>
  updatedEdits?: ReadonlyMap<string, MemoryEdit>
}

type WriteOptions = {
  snapshotRevision: number
  guardForgetRevision?: number
  relearnAfterRevision?: number
  clearGuardIds?: readonly string[]
  shrinkOnly?: boolean
  allowDemoteToArchival?: boolean
  allowArchivalDemotion?: boolean
  author: MemoryAuthor
  now: number
  redact: (text: string) => string
  onDrop?: (reason: MemoryPipelineDropReason, count?: number) => void
  telemetry?: AttemptTelemetryBuffer
  beforeForgetCascade?: (ctx: BeforeForgetCascadeContext) => BeforeForgetCascadeResult
  beforeNonForgetEdits?: (ctx: BeforeNonForgetEditsContext) => BeforeNonForgetEditsResult
}

export function recordMemoryEvent(db: DatabaseSync, revision: number, op: MemoryEdit['op'], itemId: string,
  successor: string | null, bucket: MemoryBucket, author: MemoryAuthor, now: number, minRevision: number | null = null) {
  db.prepare(`INSERT INTO memory_events(revision,op,item_id,successor_id,bucket,author_kind,author_scope,
    author_delivery_id,author_turn_id,tool_call_id,min_created_revision,session_id,created_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(revision, op, itemId, successor, bucket, author.kind, author.scope ?? null,
      author.deliveryId ?? null, author.turnId ?? null, author.toolCallId ?? null, minRevision, author.sessionId ?? null, now)
}

type Row = Pick<MemoryItem, 'id' | 'category' | 'content' | 'factKey' | 'handle'> & {
  created: number
  tier: MemoryTier
}
const normalized = (content: string) => content.normalize('NFKC').trim()

function hasContaminatedSource(
  db: DatabaseSync,
  ids: readonly string[],
  sameBatchForgottenMessageIds: ReadonlySet<string>,
  strict: boolean,
): boolean {
  if (!ids.length) return false
  if (ids.some(id => sameBatchForgottenMessageIds.has(id))) return true
  const predicate = isMessageForgottenOrSuppressedSql(db, 'je.value')
  if (predicate === '1 = 1') return true
  if (strict) {
    return Boolean(
      db.prepare(`SELECT 1 FROM json_each(?) AS je WHERE ${predicate} LIMIT 1`).get(JSON.stringify(ids)),
    )
  }
  const flagged = db.prepare(`SELECT je.value AS id FROM json_each(?) AS je WHERE ${predicate}`)
    .all(JSON.stringify(ids)) as { id: string }[]
  if (!flagged.length) return false
  const msgStmt = db.prepare('SELECT text FROM messages WHERE id = ?')
  const linkedForgottenStmt = db.prepare(`
    SELECT 1 FROM memory_item_sources s
    JOIN memory_items i ON i.id = s.item_id
    WHERE s.message_id = ? AND i.status = 'forgotten'
    LIMIT 1
  `)
  const hasAmbientSuppressed = Boolean(
    db.prepare("SELECT 1 FROM pragma_table_info('ambient_notices') WHERE name = 'suppressed_at_ms'").get(),
  )
  const ambientStmt = hasAmbientSuppressed
    ? db.prepare('SELECT 1 FROM ambient_notices WHERE message_id = ? AND suppressed_at_ms IS NOT NULL LIMIT 1')
    : undefined
  for (const { id } of flagged) {
    if (ambientStmt?.get(id)) return true
    const msgRow = msgStmt.get(id) as { text: string } | undefined
    if (!msgRow) return true
    if (isMessageWhollyForgotten(db, id, msgRow.text)) return true
    if (!linkedForgottenStmt.get(id)) return true
  }
  return false
}

function referencesSameBatchForget(
  refs: ReadonlySet<string>,
  sameBatchForgetItemIds: ReadonlySet<string>,
  sameBatchForgetHandles: ReadonlyMap<string, string>,
): boolean {
  for (const ref of refs) {
    if (sameBatchForgetItemIds.has(ref) || sameBatchForgetHandles.has(ref)) return true
  }
  return false
}

// Caller holds BEGIN IMMEDIATE across the privacy fence, CAS checks, allocation and receipt.
export function applyMemoryEdits(db: DatabaseSync, edits: readonly MemoryEdit[], options: WriteOptions) {
  const { snapshotRevision, author, now, redact } = options
  if (author.toolCallId != null && !author.turnId) throw new Error('memory_tool_turn_required')
  const noopKey = author.toolCallId == null ? undefined : 'memory_tool_noop:' + JSON.stringify([author.turnId, author.toolCallId])
  const noop = noopKey && readState(db, noopKey)
  if (noop === 'memory_budget_exceeded' || noop === 'memory_forgotten_guard_blocked') {
    return { status: 'duplicate', applied: 0, reinforced: 0, dispositions: [] as MemoryWriteDisposition[], error: noop } as const
  }
  if (noopKey && (noop || db.prepare('SELECT 1 FROM memory_events WHERE author_turn_id=? AND tool_call_id=?')
    .get(author.turnId!, author.toolCallId!))) {
    return { status: 'duplicate', applied: 0, reinforced: 0, dispositions: [] as MemoryWriteDisposition[] } as const
  }
  const forgetFence = options.guardForgetRevision ?? snapshotRevision
  const maxForget = latestForgetRevision(db)
  if (db.prepare("SELECT 1 FROM memory_events WHERE op='forget' AND revision>? LIMIT 1").get(snapshotRevision)
    || maxForget > forgetFence
    || maxForget > snapshotRevision) {
    return { status: 'forgotten', applied: 0, reinforced: 0, dispositions: [] as MemoryWriteDisposition[] } as const
  }
  const revision = nextMemoryRevision(db)
  const hasTiers = memoryTiersSchemaAvailable(db)
  const allowArchivalDemotion = Boolean(options.allowDemoteToArchival ?? options.allowArchivalDemotion)
  let error: 'memory_budget_exceeded' | 'memory_forgotten_guard_blocked' | undefined
  let applied = 0
  let reinforced = 0
  // Only the first event carries the unique call receipt. All group edges retain provenance.
  let eventAuthor = author
  function event(op: MemoryEdit['op'], id: string, bucket: MemoryBucket, successor: string | null, minRevision?: number) {
    recordMemoryEvent(db, revision, op, id, successor, bucket, eventAuthor, now, minRevision)
    eventAuthor = { ...author, toolCallId: undefined }
  }
  const indexedEdits = edits.map((edit, origIndex) => ({
    edit,
    origIndex,
    operationId: edit.operationId ?? `op:${origIndex}`,
  }))
  const forgetEntries = indexedEdits.filter(entry => entry.edit.op === 'forget')
  const nonForgetEntries = indexedEdits.filter(entry => entry.edit.op !== 'forget')
  const dispositions: MemoryWriteDisposition[] = Array.from({ length: edits.length })

  const sameBatchForgetDigests = new Set<string>()
  const sameBatchForgetItemIds = new Set<string>()
  const sameBatchForgottenMessageIds = new Set<string>()
  const sameBatchForgetHandles = new Map<string, string>()
  const handleByItemId = forgetEntries.length
    ? new Map(
      (db.prepare('SELECT id, handle FROM memory_items WHERE handle IS NOT NULL').all() as { id: string; handle: string }[])
        .map(r => [r.id, r.handle]),
    )
    : new Map<string, string>()

  const batchCascadeItemIds: string[] = []
  const batchCascadeMessageIds: string[] = []
  const batchCascadeGuardTexts: string[] = []
  let skipCascadeTextGuard = false

  if (forgetEntries.length) {
    // Resolve all same-batch forget targets against the same initial snapshot BEFORE any forget mutates memory_items,
    // so overlapping forget ops (e.g. forget [u1] followed by forget [u1, u2]) never skip later valid targets.
    const initialForgetCandidates = db.prepare(`SELECT id,category,handle,created_revision AS created FROM memory_items
      WHERE status<>'forgotten' AND (retired_revision IS NULL OR retired_revision<=?)`).all(snapshotRevision) as Row[]
    const resolvedForgets = forgetEntries.map(({ edit, origIndex, operationId }) => {
      const refs = new Set(edit.targets ?? [])
      const targets = new Set<Row>()
      for (const ref of refs) {
        const matches = initialForgetCandidates.filter(row => row.id === ref || row.handle === ref)
        if (matches.length === 1) targets.add(matches[0]!)
      }
      const parents = [...targets]
      const valid = refs.size > 0
        && targets.size === refs.size
        && !parents.some(r => r.created > snapshotRevision || memoryBucket(r.category) !== edit.bucket)
      return { edit, origIndex, operationId, targets: valid ? parents : undefined }
    })

    const executedItemIds = new Set<string>()
    const chainResultByItemId = new Map<string, { headId: string; handle?: string }>()
    for (const { edit, origIndex, operationId, targets } of resolvedForgets) {
      if (!targets) {
        options.onDrop?.('memory_write_invalid_or_stale_target')
        dispositions[origIndex] = {
          operationId,
          op: 'forget',
          status: 'stale_target',
          resultingBucket: edit.bucket,
          dropReason: 'memory_write_invalid_or_stale_target',
        }
        continue
      }
      let changed = false
      let newlyForgotten = false
      let lastItemId: string | undefined
      let lastHandle: string | undefined
      for (const row of targets) {
        if (executedItemIds.has(row.id)) {
          const prior = chainResultByItemId.get(row.id)
          lastItemId = prior?.headId ?? row.id
          lastHandle = prior?.handle ?? row.handle ?? undefined
          changed = true
          continue
        }
        const itemIds = collectForgetChainItemIds(db, row.id)
        const contents = collectForgetChainContents(db, row.id)
        const forgotten = forgetMemoryChain(db, row.id, revision, now, snapshotRevision, redact)
        if (!forgotten) continue
        const headHandle = handleByItemId.get(forgotten.headId)
        for (const forgottenId of itemIds) {
          executedItemIds.add(forgottenId)
          chainResultByItemId.set(forgottenId, { headId: forgotten.headId, handle: headHandle })
          sameBatchForgetItemIds.add(forgottenId)
          const h = handleByItemId.get(forgottenId)
          if (h) sameBatchForgetHandles.set(h, forgottenId)
        }
        for (const msgId of collectSourceMessageIdsForItems(db, itemIds)) {
          sameBatchForgottenMessageIds.add(msgId)
        }
        for (const chainRow of contents) {
          sameBatchForgetDigests.add(memoryContentDigest(chainRow.content))
          const base = redactMemoryBase(chainRow.content, redact)
          if (base && base !== '[forgotten]') sameBatchForgetDigests.add(memoryContentDigest(base))
          const guard = buildForgottenGuardText(chainRow.content, redact)
          if (guard) {
            sameBatchForgetDigests.add(memoryContentDigest(guard))
            batchCascadeGuardTexts.push(guard)
          }
        }
        event('forget', forgotten.headId, forgotten.bucket, null, forgotten.minRevision)
        batchCascadeItemIds.push(...itemIds)
        lastItemId = forgotten.headId
        lastHandle = headHandle
        changed = true
        newlyForgotten = true
      }
      if (!changed) {
        options.onDrop?.('memory_write_invalid_or_stale_target')
        dispositions[origIndex] = {
          operationId,
          op: 'forget',
          status: 'stale_target',
          resultingBucket: edit.bucket,
          dropReason: 'memory_write_invalid_or_stale_target',
        }
        continue
      }
      dispositions[origIndex] = {
        operationId,
        op: 'forget',
        status: 'applied',
        ...(lastItemId && { itemId: lastItemId }),
        ...(lastHandle && { handle: lastHandle }),
        resultingBucket: edit.bucket,
      }
      if (newlyForgotten) applied++
    }
  }

  if (options.beforeForgetCascade) {
    const extraForget = options.beforeForgetCascade({
      revision,
      forgetFence,
      snapshotRevision,
      sameBatchForgetDigests,
      sameBatchForgottenMessageIds,
    })
    applied += extraForget.applied
    batchCascadeItemIds.push(...extraForget.forgottenItemIds)
    for (const msgId of extraForget.forgottenMessageIds) {
      sameBatchForgottenMessageIds.add(msgId)
      batchCascadeMessageIds.push(msgId)
    }
    batchCascadeGuardTexts.push(...extraForget.guardTexts)
    if (extraForget.skipTextGuard) skipCascadeTextGuard = true
  }

  if (batchCascadeItemIds.length > 0 || batchCascadeMessageIds.length > 0 || batchCascadeGuardTexts.length > 0) {
    const uniqueItemIds = [...new Set(batchCascadeItemIds)]
    const uniqueMsgIds = [...new Set([
      ...collectSourceMessageIdsForItems(db, uniqueItemIds),
      ...batchCascadeMessageIds,
    ])]
    cascadeForgetChatRadarSync(db, {
      forgottenItemIds: uniqueItemIds,
      forgottenMessageIds: uniqueMsgIds,
      guardTexts: [...new Set(batchCascadeGuardTexts)],
      revision,
      now,
      ...(skipCascadeTextGuard && { skipTextGuard: true }),
    })
  }

  let cancelledOperationIds: ReadonlySet<string> | undefined
  let cancelledReasons: ReadonlyMap<string, {
    status: 'stale_target' | 'guard_blocked' | 'invalid_evidence'
    dropReason: MemoryPipelineDropReason
  }> | undefined
  let updatedEdits: ReadonlyMap<string, MemoryEdit> | undefined
  if (options.beforeNonForgetEdits) {
    const extra = options.beforeNonForgetEdits({
      revision,
      forgetFence,
      snapshotRevision,
      sameBatchForgetDigests,
      sameBatchForgottenMessageIds,
      sameBatchGuardTexts: batchCascadeGuardTexts,
      nonForgetEdits: nonForgetEntries,
    })
    applied += extra.applied
    cancelledOperationIds = extra.cancelledOperationIds
    cancelledReasons = extra.cancelledReasons
    updatedEdits = extra.updatedEdits
  }

  for (const { edit: rawEdit, origIndex, operationId } of nonForgetEntries) {
    if (cancelledOperationIds?.has(operationId)) {
      const reason = cancelledReasons?.get(operationId) ?? {
        status: 'stale_target' as const,
        dropReason: 'memory_write_invalid_or_stale_target' as const,
      }
      if (reason.status === 'guard_blocked') error ??= 'memory_forgotten_guard_blocked'
      options.onDrop?.(reason.dropReason)
      dispositions[origIndex] = {
        operationId,
        op: rawEdit.op,
        status: reason.status,
        resultingBucket: rawEdit.bucket,
        dropReason: reason.dropReason,
      }
      continue
    }
    const edit = updatedEdits?.get(operationId) ?? rawEdit
    const tierCol = hasTiers ? "coalesce(tier,'core') AS tier" : "'core' AS tier"
    const rows = db.prepare(`SELECT id,category,handle,fact_key AS factKey,content,created_revision AS created,${tierCol}
      FROM memory_items WHERE status='active'`).all() as Row[]
    const refs = new Set(edit.targets ?? [])
    const targets = new Set<Row>()
    for (const ref of refs) {
      const matches = rows.filter(row => row.id === ref || row.handle === ref)
      if (matches.length === 1) targets.add(matches[0]!)
    }
    if ((edit.op === 'add') !== (refs.size === 0) || targets.size !== refs.size) {
      if (
        (edit.op === 'replace' || edit.op === 'reinforce')
        && referencesSameBatchForget(refs, sameBatchForgetItemIds, sameBatchForgetHandles)
      ) {
        error ??= 'memory_forgotten_guard_blocked'
        options.onDrop?.('memory_write_guard_blocked')
        dispositions[origIndex] = {
          operationId,
          op: edit.op,
          status: 'guard_blocked',
          resultingBucket: edit.bucket,
          dropReason: 'memory_write_guard_blocked',
        }
      } else {
        options.onDrop?.('memory_write_invalid_or_stale_target')
        dispositions[origIndex] = {
          operationId,
          op: edit.op,
          status: 'stale_target',
          resultingBucket: edit.bucket,
          dropReason: 'memory_write_invalid_or_stale_target',
        }
      }
      continue
    }
    const parents = [...targets]
    if (parents.some(r => r.created > snapshotRevision || memoryBucket(r.category) !== edit.bucket)) {
      options.onDrop?.('memory_write_invalid_or_stale_target')
      dispositions[origIndex] = {
        operationId,
        op: edit.op,
        status: 'stale_target',
        resultingBucket: edit.bucket,
        dropReason: 'memory_write_invalid_or_stale_target',
      }
      continue
    }
    if (edit.op === 'reinforce') {
      if (author.kind !== 'reviewer' && author.kind !== 'dream') {
        options.onDrop?.('memory_write_invalid_or_stale_target')
        dispositions[origIndex] = {
          operationId,
          op: 'reinforce',
          status: 'stale_target',
          resultingBucket: edit.bucket,
          dropReason: 'memory_write_invalid_or_stale_target',
        }
        continue
      }
      if (refs.size !== 1 || targets.size !== 1) {
        options.onDrop?.('memory_write_invalid_or_stale_target')
        dispositions[origIndex] = {
          operationId,
          op: 'reinforce',
          status: 'stale_target',
          resultingBucket: edit.bucket,
          dropReason: 'memory_write_invalid_or_stale_target',
        }
        continue
      }
      const parent = parents[0]!
      const parentDigest = memoryContentDigest(redact(parent.content).trim())
      const parentRawDigest = memoryContentDigest(parent.content)
      if (
        sameBatchForgetItemIds.has(parent.id)
        || sameBatchForgetDigests.has(parentDigest)
        || sameBatchForgetDigests.has(parentRawDigest)
        || activeGuardsForDigest(db, parentDigest).length > 0
        || hasLegacyForgottenDigest(db, parentDigest)
      ) {
        error ??= 'memory_forgotten_guard_blocked'
        options.onDrop?.('memory_write_guard_blocked')
        dispositions[origIndex] = {
          operationId,
          op: 'reinforce',
          status: 'guard_blocked',
          itemId: parent.id,
          handle: parent.handle ?? undefined,
          resultingBucket: edit.bucket,
          dropReason: 'memory_write_guard_blocked',
        }
        continue
      }
      const rawNonEmpty = [...new Set([
        ...edit.sourceMessageIds.map(id => id.trim()).filter(Boolean),
        ...(edit.rawSourceMessageIds ?? []).map(id => id.trim()).filter(Boolean),
      ])]
      if (hasContaminatedSource(db, rawNonEmpty, sameBatchForgottenMessageIds, true)) {
        error ??= 'memory_forgotten_guard_blocked'
        options.onDrop?.('memory_write_guard_blocked')
        dispositions[origIndex] = {
          operationId,
          op: 'reinforce',
          status: 'guard_blocked',
          itemId: parent.id,
          handle: parent.handle ?? undefined,
          resultingBucket: edit.bucket,
          dropReason: 'memory_write_guard_blocked',
        }
        continue
      }
      const trimmedSources = edit.sourceMessageIds.map(id => id.trim())
      const sources = [...new Set(trimmedSources.filter(Boolean))]
      if (!sources.length || trimmedSources.some(id => !id)) {
        options.onDrop?.('review_invalid_source_ids')
        dispositions[origIndex] = {
          operationId,
          op: 'reinforce',
          status: 'invalid_evidence',
          itemId: parent.id,
          handle: parent.handle ?? undefined,
          resultingBucket: edit.bucket,
          dropReason: 'review_invalid_source_ids',
        }
        continue
      }
      const validUserRows = db.prepare(
        "SELECT id FROM messages WHERE role = 'user' AND id IN (SELECT value FROM json_each(?))",
      ).all(JSON.stringify(sources)) as { id: string }[]
      if (validUserRows.length !== sources.length) {
        options.onDrop?.('review_invalid_source_ids')
        dispositions[origIndex] = {
          operationId,
          op: 'reinforce',
          status: 'invalid_evidence',
          itemId: parent.id,
          handle: parent.handle ?? undefined,
          resultingBucket: edit.bucket,
          dropReason: 'review_invalid_source_ids',
        }
        continue
      }
      const existingRows = db.prepare(`
        SELECT message_id AS id FROM memory_item_sources WHERE item_id = ?
        UNION
        SELECT source_user_message_id AS id FROM memory_items WHERE id = ? AND source_user_message_id IS NOT NULL
      `).all(parent.id, parent.id) as { id: string }[]
      const existingSet = new Set(existingRows.map(r => r.id))
      const newSources = sources.filter(id => !existingSet.has(id))
      if (newSources.length === 0) {
        options.onDrop?.('memory_write_exact_duplicate')
        dispositions[origIndex] = {
          operationId,
          op: 'reinforce',
          status: 'duplicate',
          duplicateKind: 'already_linked',
          itemId: parent.id,
          handle: parent.handle ?? undefined,
          resultingBucket: edit.bucket,
          dropReason: 'memory_write_exact_duplicate',
        }
        continue
      }
      const ins = db.prepare(
        'INSERT OR IGNORE INTO memory_item_sources(item_id, message_id) SELECT ?, value FROM json_each(?)',
      ).run(parent.id, JSON.stringify(newSources))
      const linkedCount = Number(ins.changes ?? 0)
      if (linkedCount === 0) {
        options.onDrop?.('memory_write_exact_duplicate')
        dispositions[origIndex] = {
          operationId,
          op: 'reinforce',
          status: 'duplicate',
          duplicateKind: 'already_linked',
          itemId: parent.id,
          handle: parent.handle ?? undefined,
          resultingBucket: edit.bucket,
          dropReason: 'memory_write_exact_duplicate',
        }
        continue
      }
      reinforced++
      recordMemoriesReinforced(options.telemetry, 1)
      dispositions[origIndex] = {
        operationId,
        op: 'reinforce',
        status: 'reinforced',
        itemId: parent.id,
        handle: parent.handle ?? undefined,
        resultingBucket: edit.bucket,
        reinforcedSourceCount: linkedCount,
      }
      continue
    }
    if (!('content' in edit)) {
      let changed = false
      let lastItemId: string | undefined
      let lastHandle: string | undefined
      for (const row of targets) {
        db.prepare("UPDATE memory_items SET status='superseded',retired_revision=?,updated_at_ms=? WHERE id=?").run(revision, now, row.id)
        event('retire', row.id, edit.bucket, null)
        lastItemId = row.id
        lastHandle = row.handle ?? undefined
        changed = true
      }
      if (!changed) {
        options.onDrop?.('memory_write_invalid_or_stale_target')
        dispositions[origIndex] = {
          operationId,
          op: edit.op,
          status: 'stale_target',
          resultingBucket: edit.bucket,
          dropReason: 'memory_write_invalid_or_stale_target',
        }
        continue
      }
      dispositions[origIndex] = {
        operationId,
        op: edit.op,
        status: 'applied',
        ...(lastItemId && { itemId: lastItemId }),
        ...(lastHandle && { handle: lastHandle }),
        resultingBucket: edit.bucket,
      }
    } else {
      if (edit.trustedFullSources && author.kind !== 'reviewer' && author.kind !== 'dream') {
        options.onDrop?.('memory_write_invalid_or_stale_target')
        dispositions[origIndex] = {
          operationId,
          op: edit.op,
          status: 'stale_target',
          resultingBucket: edit.bucket,
          dropReason: 'memory_write_invalid_or_stale_target',
        }
        continue
      }
      const category = edit.category ?? parents[0]?.category ?? (edit.bucket === 'user' ? 'preference' : 'ongoing_fact')
      const content = redact(edit.content).trim()
      if (!content || content.includes('\0') || Array.from(content).length > 500 || memoryBucket(category) !== edit.bucket) {
        options.onDrop?.('memory_write_invalid_content_or_category')
        dispositions[origIndex] = {
          operationId,
          op: edit.op,
          status: 'invalid_evidence',
          resultingBucket: edit.bucket,
          dropReason: 'memory_write_invalid_content_or_category',
        }
        continue
      }
      const liveDemotionAllowed = allowArchivalDemotion && category === 'ongoing_fact' && coreMemoryPressure(rows).pressured
      const tierResolution = resolveEditTier({
        op: edit.op,
        bucket: edit.bucket,
        requestedTier: edit.tier,
        parentTiers: parents.map(p => p.tier),
        authorKind: author.kind,
        allowArchivalDemotion: liveDemotionAllowed,
      })
      if (!tierResolution.ok || (!hasTiers && tierResolution.tier === 'archival')) {
        options.onDrop?.('memory_write_invalid_content_or_category')
        dispositions[origIndex] = {
          operationId,
          op: edit.op,
          status: 'invalid_evidence',
          resultingBucket: edit.bucket,
          dropReason: 'memory_write_invalid_content_or_category',
        }
        continue
      }
      const resolvedTier = tierResolution.tier
      const sources = [...new Set(
        edit.sourceMessageIds !== undefined
          ? edit.sourceMessageIds
          : (author.sourceMessageIds ?? (author.sourceMessageId ? [author.sourceMessageId] : [])),
      )]
      const inWindowSet = new Set(sources)
      const outOfWindowRawSources = [...new Set(
        (edit.rawSourceMessageIds ?? [])
          .map(id => id.trim())
          .filter(id => Boolean(id) && !inWindowSet.has(id)),
      )]
      if (
        hasContaminatedSource(db, sources, sameBatchForgottenMessageIds, Boolean(edit.trustedFullSources))
        || hasContaminatedSource(db, outOfWindowRawSources, sameBatchForgottenMessageIds, true)
      ) {
        error ??= 'memory_forgotten_guard_blocked'
        options.onDrop?.('memory_write_guard_blocked')
        dispositions[origIndex] = {
          operationId,
          op: edit.op,
          status: 'guard_blocked',
          resultingBucket: edit.bucket,
          dropReason: 'memory_write_guard_blocked',
        }
        continue
      }
      const digest = memoryContentDigest(content)
      const canRelearn = edit.relearnOverride === true
        && (author.kind === 'router' || author.kind === 'thread')
        && options.relearnAfterRevision !== undefined
      const exactGuards = activeGuardsForDigest(db, digest)
      const clearCandidates = canRelearn ? activeGuardsByIds(db, options.clearGuardIds ?? []) : []
      const legacyBlocked = hasLegacyForgottenDigest(db, digest)
      const factKeyText = typeof edit.factKey === 'string' ? edit.factKey.trim() : ''
      const factKeyVariants = factKeyText
        ? [...new Set([factKeyText, redactMemoryBase(factKeyText, redact).trim(), buildForgottenGuardText(factKeyText, redact)].filter(Boolean))]
        : []
      const factKeyDigests = factKeyVariants.map(memoryContentDigest)
      const factKeyGuards = factKeyDigests.flatMap(d => activeGuardsForDigest(db, d))
      const factKeyGuardBlocked = factKeyVariants.some(v => exactGuardIdentityMatches(v, batchCascadeGuardTexts))
        || factKeyDigests.some(d => hasLegacyForgottenDigest(db, d) || sameBatchForgetDigests.has(d))
        || (!canRelearn ? factKeyGuards.length > 0 : factKeyGuards.some(g => g.forgetRevision > options.relearnAfterRevision!))
      if (factKeyGuardBlocked) {
        error ??= 'memory_forgotten_guard_blocked'
        options.onDrop?.('memory_write_guard_blocked')
        dispositions[origIndex] = {
          operationId,
          op: edit.op,
          status: 'guard_blocked',
          resultingBucket: edit.bucket,
          dropReason: 'memory_write_guard_blocked',
        }
        continue
      }
      if (!canRelearn) {
        if (exactGuards.length > 0 || legacyBlocked || sameBatchForgetDigests.has(digest)) {
          error ??= 'memory_forgotten_guard_blocked'
          options.onDrop?.('memory_write_guard_blocked')
          dispositions[origIndex] = {
            operationId,
            op: edit.op,
            status: 'guard_blocked',
            resultingBucket: edit.bucket,
            dropReason: 'memory_write_guard_blocked',
          }
          continue
        }
      } else if (
        exactGuards.some(g => g.forgetRevision > options.relearnAfterRevision!)
        || clearCandidates.some(g => g.forgetRevision > options.relearnAfterRevision!)
      ) {
        error ??= 'memory_forgotten_guard_blocked'
        options.onDrop?.('memory_write_guard_blocked')
        dispositions[origIndex] = {
          operationId,
          op: edit.op,
          status: 'guard_blocked',
          resultingBucket: edit.bucket,
          dropReason: 'memory_write_guard_blocked',
        }
        continue
      }
      const remaining = rows.filter(r => !targets.has(r))
      const counter = 'memory_handle_seq_' + edit.bucket
      let sequence = Number(readState(db, counter) ?? 0) + 1
      let handle = edit.bucket[0] + String(sequence)
      // A legacy fact_key may already occupy the default key for this number.
      while (!edit.factKey && remaining.some(r => r.category === category && r.factKey === handle)) {
        handle = edit.bucket[0] + String(++sequence)
      }
      const comparison = normalized(content)
      const tierOnlyTransition = targets.size === 1 && isTierOnlyTransition(
        { category: parents[0]!.category, bucket: memoryBucket(parents[0]!.category), content: parents[0]!.content, tier: parents[0]!.tier },
        { category, bucket: edit.bucket, content, tier: resolvedTier },
      )
      const preserveParentFactKey = tierOnlyTransition
        && edit.factKey === undefined
        && !(parents[0]!.factKey.startsWith('legacy_') && content.startsWith('\uFEFF'))
        && !remaining.some(r => r.category === category && r.factKey === parents[0]!.factKey)
      const factKey = preserveParentFactKey ? parents[0]!.factKey : (edit.factKey === undefined ? handle : redact(edit.factKey))
      if (!factKey.trim()) {
        options.onDrop?.('memory_write_invalid_content_or_category')
        dispositions[origIndex] = {
          operationId,
          op: edit.op,
          status: 'invalid_evidence',
          resultingBucket: edit.bucket,
          dropReason: 'memory_write_invalid_content_or_category',
        }
        continue
      }
      const contentDup = remaining.find(r => normalized(redact(r.content)) === comparison)
      if (contentDup) {
        options.onDrop?.('memory_write_exact_duplicate')
        dispositions[origIndex] = {
          operationId,
          op: edit.op,
          status: 'duplicate',
          duplicateKind: 'exact_content',
          itemId: contentDup.id,
          handle: contentDup.handle ?? undefined,
          resultingBucket: memoryBucket(contentDup.category),
          dropReason: 'memory_write_exact_duplicate',
        }
        continue
      }
      const factKeyDup = remaining.find(r => r.category === category && r.factKey === factKey)
      if (factKeyDup) {
        options.onDrop?.('memory_write_exact_duplicate')
        dispositions[origIndex] = {
          operationId,
          op: edit.op,
          status: 'duplicate',
          duplicateKind: 'fact_key_conflict',
          itemId: factKeyDup.id,
          handle: factKeyDup.handle ?? undefined,
          resultingBucket: memoryBucket(factKeyDup.category),
          dropReason: 'memory_write_exact_duplicate',
        }
        continue
      }
      if (targets.size === 1 && normalized(parents[0]!.content) === comparison && parents[0]!.category === category && !tierOnlyTransition) {
        options.onDrop?.('memory_write_exact_duplicate')
        dispositions[origIndex] = {
          operationId,
          op: edit.op,
          status: 'duplicate',
          duplicateKind: 'exact_content',
          itemId: parents[0]!.id,
          handle: parents[0]!.handle ?? undefined,
          resultingBucket: edit.bucket,
          dropReason: 'memory_write_exact_duplicate',
        }
        continue
      }
      const budgetCheck = checkPostTxTierBudgets({
        currentRows: rows,
        remaining,
        candidate: { handle, factKey, content, category, tier: resolvedTier },
        bucket: edit.bucket,
        resolvedTier,
        shrinkOnly: Boolean(options.shrinkOnly),
      })
      if (!budgetCheck.ok) {
        if (budgetCheck.reason !== 'shrink_blocked') error = 'memory_budget_exceeded'
        if (budgetCheck.reason === 'core_budget_exceeded' && edit.bucket === 'memory' && resolvedTier === 'core') {
          markMemoryPressureReliefNeeded(db)
        }
        options.onDrop?.('memory_write_budget_or_shrink_blocked')
        dispositions[origIndex] = {
          operationId,
          op: edit.op,
          status: 'budget_exceeded',
          resultingBucket: edit.bucket,
          dropReason: 'memory_write_budget_or_shrink_blocked',
        }
        continue
      }
      if (canRelearn) {
        clearForgottenGuards(
          db,
          [...exactGuards.map(g => g.id), ...clearCandidates.map(g => g.id)],
          digest,
          options.relearnAfterRevision!,
          now,
        )
      }
      const id = randomUUID()
      const effectiveSources = tierOnlyTransition
        ? [...new Set([...collectCleanInheritedParentSources(db, [parents[0]!.id], sameBatchForgottenMessageIds), ...sources])]
        : sources
      const singleSource = effectiveSources.length === 1 ? effectiveSources[0]! : null
      for (const row of targets) db.prepare("UPDATE memory_items SET status='superseded',retired_revision=?,updated_at_ms=? WHERE id=?")
        .run(revision, now, row.id)
      if (hasTiers) {
        db.prepare(`INSERT INTO memory_items(id,handle,category,fact_key,content,status,tier,source_user_message_id,created_revision,created_at_ms,updated_at_ms)
          VALUES(?,?,?,?,?,'active',?,?,?,?,?)`).run(id, handle, category, factKey, content, resolvedTier, singleSource, revision, now, now)
      } else {
        db.prepare(`INSERT INTO memory_items(id,handle,category,fact_key,content,status,source_user_message_id,created_revision,created_at_ms,updated_at_ms)
          VALUES(?,?,?,?,?,'active',?,?,?,?)`).run(id, handle, category, factKey, content, singleSource, revision, now, now)
      }
      if (effectiveSources.length) {
        db.prepare('INSERT OR IGNORE INTO memory_item_sources(item_id,message_id) SELECT ?,value FROM json_each(?)')
          .run(id, JSON.stringify(effectiveSources))
      }
      for (const row of targets) {
        db.prepare('UPDATE memory_items SET superseded_by_id=? WHERE id=?').run(id, row.id)
        event('replace', row.id, edit.bucket, id)
      }
      if (!targets.size) event('add', id, edit.bucket, null)
      dispositions[origIndex] = {
        operationId,
        op: edit.op,
        status: 'applied',
        itemId: id,
        handle,
        resultingBucket: edit.bucket,
        resultingTier: resolvedTier,
        ...(tierOnlyTransition && { tierOnlyTransition: true }),
      }
    }
    applied++
  }
  if (applied) saveState(db, 'memory_revision', String(revision))
  // A completed no-op has no edit to audit. Keep its receipt so a later retry
  // cannot turn an earlier deduplication into a new fact after retirement.
  else if (!reinforced && noopKey) saveState(db, noopKey, error ?? '1')
  return { status: 'processed', applied, reinforced, dispositions, ...(error && { error }) } as const
}

export function commitMemoryEdits(db: DatabaseSync, edits: readonly MemoryEdit[], options: WriteOptions) {
  return transaction(db, () => applyMemoryEdits(db, edits, options))
}
