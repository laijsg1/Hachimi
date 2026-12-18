import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { MemoryCategory, MemoryItem } from '@hachimi/protocol'
import { memoryBucket, memoryBudgets, memoryLineBytes } from '../memory-format.ts'
import type { MemoryBucket } from '../memory-format.ts'
import type { MemoryPipelineDropReason } from '../memory-pipeline-telemetry.ts'
import { cascadeForgetChatRadarSync, collectForgetChainItemIds, collectSourceMessageIdsForItems } from './chat-dream-radar.ts'
import { transaction } from './database.ts'
import { readState, saveState } from './runtime-state.ts'
import {
  activeGuardsByIds, activeGuardsForDigest, buildForgottenGuardText, clearForgottenGuards,
  collectForgetChainContents, forgetMemoryChain, hasLegacyForgottenDigest, latestForgetRevision,
  memoryContentDigest, redactMemoryBase,
} from './memory-forget-chain.ts'

type NewFact = {
  bucket: MemoryBucket
  category?: MemoryCategory
  factKey?: string
  content: string
  sourceMessageIds?: readonly string[]
  relearnOverride?: boolean
}
export type MemoryEdit =
  | ({ op: 'add'; targets?: readonly string[] } & NewFact)
  | ({ op: 'replace'; targets: readonly string[] } & NewFact)
  | { op: 'retire' | 'forget'; bucket: MemoryBucket; targets: readonly string[] }

export type MemoryAuthor = {
  kind: NonNullable<MemoryItem['authorKind']>; scope?: string; deliveryId?: number; turnId?: string; toolCallId?: string
  sessionId?: string; sourceMessageId?: string; sourceMessageIds?: readonly string[]
}
type WriteOptions = {
  snapshotRevision: number
  guardForgetRevision?: number
  relearnAfterRevision?: number
  clearGuardIds?: readonly string[]
  shrinkOnly?: boolean
  author: MemoryAuthor
  now: number
  redact: (text: string) => string
  onDrop?: (reason: MemoryPipelineDropReason, count?: number) => void
}

export function recordMemoryEvent(db: DatabaseSync, revision: number, op: MemoryEdit['op'], itemId: string,
  successor: string | null, bucket: MemoryBucket, author: MemoryAuthor, now: number, minRevision: number | null = null) {
  db.prepare(`INSERT INTO memory_events(revision,op,item_id,successor_id,bucket,author_kind,author_scope,
    author_delivery_id,author_turn_id,tool_call_id,min_created_revision,session_id,created_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(revision, op, itemId, successor, bucket, author.kind, author.scope ?? null,
      author.deliveryId ?? null, author.turnId ?? null, author.toolCallId ?? null, minRevision, author.sessionId ?? null, now)
}

type Row = Pick<MemoryItem, 'id' | 'category' | 'content' | 'factKey' | 'handle'> & { created: number }
const normalized = (content: string) => content.normalize('NFKC').trim()

// Caller holds BEGIN IMMEDIATE across the privacy fence, CAS checks, allocation and receipt.
export function applyMemoryEdits(db: DatabaseSync, edits: readonly MemoryEdit[], options: WriteOptions) {
  const { snapshotRevision, author, now, redact } = options
  if (author.toolCallId != null && !author.turnId) throw new Error('memory_tool_turn_required')
  const noopKey = author.toolCallId == null ? undefined : 'memory_tool_noop:' + JSON.stringify([author.turnId, author.toolCallId])
  const noop = noopKey && readState(db, noopKey)
  if (noop === 'memory_budget_exceeded' || noop === 'memory_forgotten_guard_blocked') {
    return { status: 'duplicate', applied: 0, error: noop } as const
  }
  if (noopKey && (noop || db.prepare('SELECT 1 FROM memory_events WHERE author_turn_id=? AND tool_call_id=?')
    .get(author.turnId!, author.toolCallId!))) return { status: 'duplicate', applied: 0 } as const
  const forgetFence = options.guardForgetRevision ?? snapshotRevision
  const maxForget = latestForgetRevision(db)
  if (db.prepare("SELECT 1 FROM memory_events WHERE op='forget' AND revision>? LIMIT 1").get(snapshotRevision)
    || maxForget > forgetFence
    || maxForget > snapshotRevision) {
    return { status: 'forgotten', applied: 0 } as const
  }
  const revision = Number(readState(db, 'memory_revision') ?? 1) + 1
  let error: 'memory_budget_exceeded' | 'memory_forgotten_guard_blocked' | undefined
  let applied = 0
  // Only the first event carries the unique call receipt. All group edges retain provenance.
  let eventAuthor = author
  function event(op: MemoryEdit['op'], id: string, bucket: MemoryBucket, successor: string | null, minRevision?: number) {
    recordMemoryEvent(db, revision, op, id, successor, bucket, eventAuthor, now, minRevision)
    eventAuthor = { ...author, toolCallId: undefined }
  }
  const sameBatchForgetDigests = new Set<string>()
  const forgetEdits = edits.filter((e): e is { op: 'forget'; bucket: MemoryBucket; targets: readonly string[] } => e.op === 'forget')
  if (forgetEdits.length) {
    const forgetCandidates = db.prepare(`SELECT id,category,handle,created_revision AS created FROM memory_items
      WHERE status<>'forgotten' AND (retired_revision IS NULL OR retired_revision<=?)`).all(snapshotRevision) as Row[]
    for (const fe of forgetEdits) {
      const refs = new Set(fe.targets)
      const matched: Row[] = []
      for (const ref of refs) {
        const hits = forgetCandidates.filter(r => r.id === ref || r.handle === ref)
        if (hits.length === 1) matched.push(hits[0]!)
      }
      if (matched.length !== refs.size || matched.some(r => r.created > snapshotRevision || memoryBucket(r.category) !== fe.bucket)) {
        continue
      }
      for (const targetRow of matched) {
        for (const chainRow of collectForgetChainContents(db, targetRow.id)) {
          sameBatchForgetDigests.add(memoryContentDigest(chainRow.content))
          const base = redactMemoryBase(chainRow.content, redact)
          if (base && base !== '[forgotten]') sameBatchForgetDigests.add(memoryContentDigest(base))
          const guardText = buildForgottenGuardText(chainRow.content, redact)
          if (guardText) sameBatchForgetDigests.add(memoryContentDigest(guardText))
        }
      }
    }
  }
  for (const edit of edits) {
    const rows = db.prepare(`SELECT id,category,handle,fact_key AS factKey,content,created_revision AS created
      FROM memory_items WHERE status='active'`).all() as Row[]
    const refs = new Set(edit.targets ?? [])
    const targets = new Set<Row>()
    const candidates = edit.op === 'forget'
      ? db.prepare(`SELECT id,category,handle,created_revision AS created FROM memory_items
          WHERE status<>'forgotten' AND (retired_revision IS NULL OR retired_revision<=?)`).all(snapshotRevision) as Row[]
      : rows
    for (const ref of refs) {
      const matches = candidates.filter(row => row.id === ref || row.handle === ref)
      if (matches.length === 1) targets.add(matches[0]!)
    }
    if ((edit.op === 'add') !== (refs.size === 0) || targets.size !== refs.size) {
      options.onDrop?.('memory_write_invalid_or_stale_target')
      continue
    }
    const parents = [...targets]
    if (parents.some(r => r.created > snapshotRevision || memoryBucket(r.category) !== edit.bucket)) {
      options.onDrop?.('memory_write_invalid_or_stale_target')
      continue
    }
    if (!('content' in edit)) {
      let changed = false
      const forgottenItemIds: string[] = []
      const guardTexts: string[] = []
      for (const row of targets) {
        if (edit.op === 'forget') {
          const itemIds = collectForgetChainItemIds(db, row.id)
          const contents = collectForgetChainContents(db, row.id)
          const forgotten = forgetMemoryChain(db, row.id, revision, now, snapshotRevision, redact)
          if (!forgotten) continue
          event('forget', forgotten.headId, forgotten.bucket, null, forgotten.minRevision)
          forgottenItemIds.push(...itemIds)
          for (const chainRow of contents) {
            const guard = buildForgottenGuardText(chainRow.content, redact)
            if (guard) guardTexts.push(guard)
          }
        } else {
          db.prepare("UPDATE memory_items SET status='superseded',retired_revision=?,updated_at_ms=? WHERE id=?").run(revision, now, row.id)
          event('retire', row.id, edit.bucket, null)
        }
        changed = true
      }
      if (edit.op === 'forget' && forgottenItemIds.length > 0) {
        cascadeForgetChatRadarSync(db, {
          forgottenItemIds: [...new Set(forgottenItemIds)],
          forgottenMessageIds: collectSourceMessageIdsForItems(db, forgottenItemIds),
          guardTexts: [...new Set(guardTexts)],
          revision,
          now,
        })
      }
      if (!changed) {
        options.onDrop?.('memory_write_invalid_or_stale_target')
        continue
      }
    } else {
      const category = edit.category ?? parents[0]?.category ?? (edit.bucket === 'user' ? 'preference' : 'ongoing_fact')
      const content = redact(edit.content).trim()
      if (!content || content.includes('\0') || Array.from(content).length > 500 || memoryBucket(category) !== edit.bucket) {
        options.onDrop?.('memory_write_invalid_content_or_category')
        continue
      }
      const digest = memoryContentDigest(content)
      const canRelearn = edit.relearnOverride === true
        && (author.kind === 'router' || author.kind === 'thread')
        && options.relearnAfterRevision !== undefined
      const exactGuards = activeGuardsForDigest(db, digest)
      const clearCandidates = canRelearn ? activeGuardsByIds(db, options.clearGuardIds ?? []) : []
      const legacyBlocked = hasLegacyForgottenDigest(db, digest)
      if (!canRelearn) {
        if (exactGuards.length > 0 || legacyBlocked || sameBatchForgetDigests.has(digest)) {
          error ??= 'memory_forgotten_guard_blocked'
          options.onDrop?.('memory_write_guard_blocked')
          continue
        }
      } else if (
        exactGuards.some(g => g.forgetRevision > options.relearnAfterRevision!)
        || clearCandidates.some(g => g.forgetRevision > options.relearnAfterRevision!)
      ) {
        error ??= 'memory_forgotten_guard_blocked'
        options.onDrop?.('memory_write_guard_blocked')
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
      const factKey = edit.factKey === undefined ? handle : redact(edit.factKey)
      const comparison = normalized(content)
      if (!factKey.trim()) {
        options.onDrop?.('memory_write_invalid_content_or_category')
        continue
      }
      if (remaining.some(r => (r.category === category && r.factKey === factKey)
        || normalized(redact(r.content)) === comparison)) {
        options.onDrop?.('memory_write_exact_duplicate')
        continue
      }
      if (targets.size === 1 && normalized(parents[0]!.content) === comparison && parents[0]!.category === category) {
        options.onDrop?.('memory_write_exact_duplicate')
        continue
      }
      const { usedBytes, limitBytes } = memoryBudgets(rows)[edit.bucket]
      const net = memoryLineBytes({ handle, factKey, content, category }) - parents.reduce((sum, row) => sum + memoryLineBytes(row), 0)
      if (options.shrinkOnly && net >= 0) {
        options.onDrop?.('memory_write_budget_or_shrink_blocked')
        continue
      }
      if (net > 0 && usedBytes + net > limitBytes) {
        error = 'memory_budget_exceeded'
        options.onDrop?.('memory_write_budget_or_shrink_blocked')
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
      const sources = [...new Set(
        edit.sourceMessageIds !== undefined
          ? edit.sourceMessageIds
          : (author.sourceMessageIds ?? (author.sourceMessageId ? [author.sourceMessageId] : [])),
      )]
      const singleSource = sources.length === 1 ? sources[0]! : null
      for (const row of targets) db.prepare("UPDATE memory_items SET status='superseded',retired_revision=?,updated_at_ms=? WHERE id=?")
        .run(revision, now, row.id)
      db.prepare(`INSERT INTO memory_items(id,handle,category,fact_key,content,status,source_user_message_id,created_revision,created_at_ms,updated_at_ms)
        VALUES(?,?,?,?,?,'active',?,?,?,?)`).run(id, handle, category, factKey, content, singleSource, revision, now, now)
      if (sources.length) {
        db.prepare('INSERT OR IGNORE INTO memory_item_sources(item_id,message_id) SELECT ?,value FROM json_each(?)')
          .run(id, JSON.stringify(sources))
      }
      for (const row of targets) {
        db.prepare('UPDATE memory_items SET superseded_by_id=? WHERE id=?').run(id, row.id)
        event('replace', row.id, edit.bucket, id)
      }
      if (!targets.size) event('add', id, edit.bucket, null)
    }
    applied++
  }
  if (applied) saveState(db, 'memory_revision', String(revision))
  // A completed no-op has no edit to audit. Keep its receipt so a later retry
  // cannot turn an earlier deduplication into a new fact after retirement.
  else if (noopKey) saveState(db, noopKey, error ?? '1')
  return { status: 'processed', applied, ...(error && { error }) } as const
}

export function commitMemoryEdits(db: DatabaseSync, edits: readonly MemoryEdit[], options: WriteOptions) {
  return transaction(db, () => applyMemoryEdits(db, edits, options))
}
