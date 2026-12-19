import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildPatrolCompareContext,
  captureAmbientPrivacy,
  isAmbientPrivacyCurrent,
  isEffectiveFirstPollWatch,
  isNonBlankSnapshotText,
  patrolPriorAlertSummaryMaxBytes,
  readPatrolPriorAlerts,
  retireWatchNoticesForRequery,
  sanitizePriorAlertSummary,
} from '../src/db/ambient-patrol-context.ts'
import {
  anyForgottenSessionMessageIds,
  isMessageForgottenOrSuppressed,
  isReplyDetailContaminated,
  sanitizeInheritedContext,
  scrubForgottenNoticeDerivedData,
  suppressedAmbientNoticeFilter,
} from '../src/db/context-suppression.ts'
import { openDatabase } from '../src/db/database.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { memoryRevision, recordHumanMemoryMessage } from '../src/db/memory-items.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { memoryObservationsVersion } from '../src/db/migration-memory-observations.ts'
import {
  patrolLifecycleSchema,
  patrolLifecycleSchemaAvailable,
  patrolLifecycleVersion,
} from '../src/db/migration-patrol-lifecycle.ts'
import { memoryTiersVersion } from '../src/db/migration-memory-tiers.ts'
import { latestVersion } from '../src/db/migrations.ts'
import { saveState } from '../src/db/runtime-state.ts'
import { insertMessage, insertMessageV2, insertTimelineMessage } from '../src/db/sessions.ts'
import {
  appendWatchAnchorBounded,
  clampWatchAnchorBytes,
  resolveMergedWatchAnchor,
  sliceUtf8Tail,
  watchAnchorMaxBytes,
  watchQueryIdentityMatches,
} from '../src/db/watch-anchor-merge.ts'
import type { WatchQueryIdentity } from '../src/db/watch-anchor-merge.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { removeAmbientSchema } from './support/schema.ts'

type DbHandle = ReturnType<typeof openDatabase>

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const now = Date.parse('2026-12-18T12:00:00Z')
const dayMs = 86_400_000

function seedGrantAndWatch(
  db: DbHandle,
  options?: {
    grantId?: string
    watchId?: string
    grantGeneration?: number
    title?: string
    anchor?: string
    forgottenAtMs?: number | null
    firstPollPolicy?: 'baseline_only' | 'check_once'
  },
) {
  const grantId = options?.grantId ?? randomUUID()
  const watchId = options?.watchId ?? randomUUID()
  const grantGeneration = options?.grantGeneration ?? 1
  db.prepare(`
    INSERT OR IGNORE INTO ambient_source_grants (
      id, connector_kind, account_id, connected_account_id, label, granted_read_tools, tool_versions_json,
      allowed_scope_json, scope_hint, grant_generation, cursor_json, scope_started_at_ms, interval_ms, enabled,
      last_sync_at_ms, last_status, created_at_ms, updated_at_ms
    ) VALUES (?, 'composio', ?, ?, 'GitHub', '["GH_LIST"]', '{"GH_LIST":"1"}', '["stars"]', 'stars', ?, '{}', NULL, 900000, 1, NULL, 'ready', ?, ?)
  `).run(grantId, `acct-${grantId}`, `conn-${grantId}`, grantGeneration, now - dayMs, now - dayMs)

  const hasFirstPollCol = Boolean(
    db.prepare("SELECT 1 FROM pragma_table_info('watch_items') WHERE name = 'first_poll_policy'").get(),
  )
  if (hasFirstPollCol) {
    db.prepare(`
      INSERT INTO watch_items (
        id, source_grant_id, source_object_id, source_object_version, grant_generation, kind, title,
        user_context_anchor, entity_kind, entity_id, query_template, resolved_public_query, public_search_query,
        approval_status, check_interval_ms, next_check_at_ms, status, expires_at_ms, created_at_ms, updated_at_ms,
        last_evidence_at_ms, origin, guard_checked_forget_revision, forgotten_at_ms, first_poll_policy
      ) VALUES (?, ?, ?, 'v1', ?, 'unanswered_question', ?, ?, 'github_repo', 'asg017/sqlite-vec', 'github_latest_release', 'asg017/sqlite-vec', NULL, 'approved', 1800000, ?, 'watching', ?, ?, ?, ?, 'connector', 0, ?, ?)
    `).run(
      watchId,
      grantId,
      `obj-${watchId}`,
      grantGeneration,
      options?.title ?? 'sqlite-vec',
      JSON.stringify(options?.anchor ?? 'Tracking sqlite-vec'),
      now,
      now + 30 * dayMs,
      now - dayMs,
      now - dayMs,
      now - dayMs,
      options?.forgottenAtMs ?? null,
      options?.firstPollPolicy ?? 'baseline_only',
    )
  } else {
    db.prepare(`
      INSERT INTO watch_items (
        id, source_grant_id, source_object_id, source_object_version, grant_generation, kind, title,
        user_context_anchor, entity_kind, entity_id, query_template, resolved_public_query, public_search_query,
        approval_status, check_interval_ms, next_check_at_ms, status, expires_at_ms, created_at_ms, updated_at_ms,
        last_evidence_at_ms, origin, guard_checked_forget_revision, forgotten_at_ms
      ) VALUES (?, ?, ?, 'v1', ?, 'unanswered_question', ?, ?, 'github_repo', 'asg017/sqlite-vec', 'github_latest_release', 'asg017/sqlite-vec', NULL, 'approved', 1800000, ?, 'watching', ?, ?, ?, ?, 'connector', 0, ?)
    `).run(
      watchId,
      grantId,
      `obj-${watchId}`,
      grantGeneration,
      options?.title ?? 'sqlite-vec',
      JSON.stringify(options?.anchor ?? 'Tracking sqlite-vec'),
      now,
      now + 30 * dayMs,
      now - dayMs,
      now - dayMs,
      now - dayMs,
      options?.forgottenAtMs ?? null,
    )
  }

  return { grantId, watchId, grantGeneration }
}

describe('Track 3a Wave 0 foundation modules', () => {
  it('applies Schema v48 defensively, upgrades v47 -> v48 idempotently, and scrubs legacy suppressed/forgotten notices', () => {
    using missingWatchDb = openDatabase(':memory:')
    removeAmbientSchema(missingWatchDb)
    missingWatchDb.exec('PRAGMA user_version = 12;')
    expect(() => patrolLifecycleSchema(missingWatchDb)).toThrow('patrol_lifecycle_migration_missing_watch_items')
    expect(missingWatchDb.prepare('PRAGMA user_version').get()).toEqual({ user_version: 12 })

    const dir = tempDir('hch-v47-mig-')
    const dbPath = join(dir, 'hachimi.sqlite')
    let sessionId = ''
    const suppressedNoticeId = randomUUID()
    const forgottenWatchNoticeId = randomUUID()
    const cleanNoticeId = randomUUID()
    let watchSuppressed = ''
    let watchForgotten = ''
    let watchClean = ''
    const legacyReplyTurnId = randomUUID()
    const legacyThreadId = randomUUID()

    {
      using v46 = openDatabase(dbPath, memoryObservationsVersion)
      expect(v46.prepare('PRAGMA user_version').get()).toEqual({ user_version: memoryObservationsVersion })
      expect(patrolLifecycleSchemaAvailable(v46)).toBe(false)
      sessionId = initializePrimary(v46, now - dayMs)

      watchSuppressed = seedGrantAndWatch(v46).watchId
      watchForgotten = seedGrantAndWatch(v46, { forgottenAtMs: now - 1000 }).watchId
      watchClean = seedGrantAndWatch(v46).watchId

      const m1 = insertMessage(v46, {
        id: suppressedNoticeId,
        sessionId,
        turnId: null,
        localId: null,
        role: 'assistant',
        text: '关注雷达 · Legacy suppressed notice plaintext',
        attachments: [],
        createdAtMs: now - 3000,
      })
      const m2 = insertMessage(v46, {
        id: forgottenWatchNoticeId,
        sessionId,
        turnId: null,
        localId: null,
        role: 'assistant',
        text: '关注雷达 · Legacy forgotten watch notice plaintext',
        attachments: [],
        createdAtMs: now - 2000,
      })
      const m3 = insertMessage(v46, {
        id: cleanNoticeId,
        sessionId,
        turnId: null,
        localId: null,
        role: 'assistant',
        text: '关注雷达 · Clean notice stays intact',
        attachments: [],
        createdAtMs: now - 1000,
      })
      expect([m1.seq, m2.seq, m3.seq]).toEqual([1, 2, 3])

      v46.prepare('INSERT INTO ambient_notices (message_id, watch_id, grant_generation, fingerprint, suppressed_at_ms) VALUES (?, ?, 1, ?, ?)')
        .run(suppressedNoticeId, watchSuppressed, 'fp-1', now - 2500)
      v46.prepare('INSERT INTO ambient_notices (message_id, watch_id, grant_generation, fingerprint, suppressed_at_ms) VALUES (?, ?, 1, ?, NULL)')
        .run(forgottenWatchNoticeId, watchForgotten, 'fp-2')
      v46.prepare('INSERT INTO ambient_notices (message_id, watch_id, grant_generation, fingerprint, suppressed_at_ms) VALUES (?, ?, 1, ?, NULL)')
        .run(cleanNoticeId, watchClean, 'fp-3')

      v46.prepare(`
        INSERT INTO delivery_outbox (id, kind, session_id, dedupe_key, payload, status, created_at_ms, next_attempt_at_ms)
        VALUES
          (?, 'ambient', ?, ?, '{}', 'pending', ?, ?),
          (?, 'ambient', ?, ?, '{}', 'pending', ?, ?),
          (?, 'ambient', ?, ?, '{}', 'pending', ?, ?)
      `).run(
        randomUUID(), sessionId, suppressedNoticeId, now - 3000, now - 3000,
        randomUUID(), sessionId, forgottenWatchNoticeId, now - 2000, now - 2000,
        randomUUID(), sessionId, cleanNoticeId, now - 1000, now - 1000,
      )

      const uReply = insertTimelineMessage(v46, {
        id: randomUUID(), sessionId, role: 'user', text: 'Follow-up on legacy notice',
        turnId: null, localId: null, attachments: [], createdAtMs: now - 500,
      }, undefined, forgottenWatchNoticeId)
      v46.prepare(`
        INSERT INTO turns (id, session_id, user_message_id, source, title, execution_status, run_epoch, input_watermark_seq, started_at_ms, ended_at_ms)
        VALUES (?, ?, ?, 'router', 'legacy-reply', 'completed', 'e1', ?, ?, ?)
      `).run(legacyReplyTurnId, sessionId, uReply.id, uReply.seq, now - 500, now - 400)
      v46.prepare(`
        INSERT INTO turn_inputs (turn_id, instruction, attachment_ids, desktop, context)
        VALUES (?, 'Follow-up on legacy notice', '[]', 0, ?)
      `).run(
        legacyReplyTurnId,
        JSON.stringify({
          version: 2,
          checkpoint: 'Legacy forgotten watch notice plaintext',
          history: [
            { role: 'assistant', text: 'Legacy forgotten watch notice plaintext' },
            { role: 'user', text: 'Safe turn' },
          ],
          replyTo: {
            id: forgottenWatchNoticeId,
            role: 'assistant',
            previewText: 'Legacy forgotten',
            turnId: null,
            text: '关注雷达 · Legacy forgotten watch notice plaintext',
            detail: '',
            imageIds: [],
          },
          recentWorkers: [],
          maxSettledOrder: 0,
        }),
      )

      const anchorMsg = insertMessageV2(v46, {
        id: randomUUID(), sessionId, role: 'system', kind: 'task_thread_anchor',
        text: 'legacy thread', turnId: null, localId: null, attachments: [], createdAtMs: now - 300,
      })
      v46.prepare('INSERT INTO sessions (id, title, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?)')
        .run(legacyThreadId, 'Legacy Thread', now - 300, now - 300)
      const legacyThreadTurnId = randomUUID()
      v46.prepare(`
        INSERT INTO turns (id, session_id, user_message_id, source, title, execution_status, run_epoch, started_at_ms)
        VALUES (?, ?, ?, 'worker', 'legacy-thread-turn', 'queued', 'e1', ?)
      `).run(legacyThreadTurnId, legacyThreadId, uReply.id, now - 300)
      v46.prepare(`
        INSERT INTO task_threads (
          session_id, primary_session_id, anchor_message_id, title, creation_key, creation_digest,
          source_message_id, inherited_context, initial_turn_id, last_active_at_ms, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, 'Legacy Thread', 'legacy-k', 'legacy-d', ?, ?, ?, ?, ?, ?)
      `).run(
        legacyThreadId, sessionId, String(anchorMsg.id), uReply.id,
        JSON.stringify({
          sourceSessionId: sessionId,
          fromMessageId: uReply.id,
          watermark: uReply.seq,
          selected: [{ id: suppressedNoticeId, text: 'Legacy suppressed' }, { id: uReply.id, text: 'Follow-up on legacy notice' }],
          history: [{ id: forgottenWatchNoticeId, text: 'Legacy forgotten' }],
        }),
        legacyThreadTurnId, now - 300, now - 300, now - 300,
      )
    }

    using db = openDatabase(dbPath, patrolLifecycleVersion)
    expect(latestVersion).toBeGreaterThanOrEqual(memoryTiersVersion)
    expect(memoryTiersVersion).toBe(49)
    expect(patrolLifecycleVersion).toBe(48)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 48 })
    expect(patrolLifecycleSchemaAvailable(db)).toBe(true)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

    const rows = db.prepare('SELECT id, seq, text FROM messages WHERE session_id = ? ORDER BY seq ASC').all(sessionId)
    expect(rows.slice(0, 3)).toEqual([
      { id: suppressedNoticeId, seq: 1, text: '' },
      { id: forgottenWatchNoticeId, seq: 2, text: '' },
      { id: cleanNoticeId, seq: 3, text: '关注雷达 · Clean notice stays intact' },
    ])
    const legacyTurnCtx = JSON.parse(String((db.prepare('SELECT context FROM turn_inputs WHERE turn_id = ?').get(legacyReplyTurnId) as { context: string }).context))
    expect(legacyTurnCtx.replyTo).toBeUndefined()
    expect(legacyTurnCtx.checkpoint).toBe('')
    expect(legacyTurnCtx.history).toEqual([{ role: 'user', text: 'Safe turn' }])
    const legacyInherited = JSON.parse(String((db.prepare('SELECT inherited_context FROM task_threads WHERE session_id = ?').get(legacyThreadId) as { inherited_context: string }).inherited_context))
    expect(legacyInherited.selected).toEqual([{ text: 'Follow-up on legacy notice', id: legacyInherited.selected[0].id }])
    expect(legacyInherited.history).toEqual([])
    expect(db.prepare('SELECT status FROM delivery_outbox WHERE dedupe_key = ?').get(suppressedNoticeId)).toEqual({ status: 'skipped' })
    expect(db.prepare('SELECT status FROM delivery_outbox WHERE dedupe_key = ?').get(forgottenWatchNoticeId)).toEqual({ status: 'skipped' })
    expect(db.prepare('SELECT status FROM delivery_outbox WHERE dedupe_key = ?').get(cleanNoticeId)).toEqual({ status: 'pending' })

    // CHECK constraint on first_poll_policy
    expect(db.prepare('SELECT first_poll_policy FROM watch_items WHERE id = ?').get(watchClean)).toEqual({ first_poll_policy: 'baseline_only' })
    db.prepare("UPDATE watch_items SET first_poll_policy = 'check_once' WHERE id = ?").run(watchClean)
    expect(() => db.prepare("UPDATE watch_items SET first_poll_policy = 'invalid_policy' WHERE id = ?").run(watchClean)).toThrow()

    // Idempotent re-run
    patrolLifecycleSchema(db)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 48 })
    expect(db.prepare('SELECT first_poll_policy FROM watch_items WHERE id = ?').get(watchClean)).toEqual({ first_poll_policy: 'check_once' })
  })

  it('appends watch anchors bounded with complete-line dedup, >=666B CJK/emoji head, and newest-suffix tail slicing', () => {
    // Complete-line dedup must NOT reject substring matches
    const subMerged = appendWatchAnchorBounded('关注 sqlite-vec v0.1.7 发布动态', 'sqlite-vec')
    expect(subMerged).toBe('关注 sqlite-vec v0.1.7 发布动态\nsqlite-vec')

    // Exact normalized complete-line duplicate IS deduped
    const deduped = appendWatchAnchorBounded('Line   One\nLine Two', '  line one \nLine Three')
    expect(deduped).toBe('Line   One\nLine Two\nLine Three')

    // Multi-byte CJK overflow preserves >= 666 B head (>= 65% of 1024 B) and newest suffix lines
    const priorCjk = '中'.repeat(300) // 900 bytes
    const freshLines = ['oldest-line-' + 'a'.repeat(120), 'middle-line-' + 'b'.repeat(120), 'newest-line-' + 'c'.repeat(120)].join('\n')
    const overflowed = appendWatchAnchorBounded(priorCjk, freshLines)
    expect(Buffer.byteLength(overflowed, 'utf8')).toBeLessThanOrEqual(watchAnchorMaxBytes)
    const [headPart, ...tailParts] = overflowed.split('\n')
    expect(Buffer.byteLength(headPart!, 'utf8')).toBeGreaterThanOrEqual(666)
    expect(tailParts.at(-1)).toBe('newest-line-' + 'c'.repeat(120))
    expect(overflowed).not.toContain('oldest-line-')

    // 4-byte emoji boundary rounding still guarantees >= 666 B head
    const priorEmoji = '🚀'.repeat(220) // 880 bytes (4 bytes each)
    const emojiOverflow = appendWatchAnchorBounded(priorEmoji, 'x'.repeat(500))
    expect(Buffer.byteLength(emojiOverflow, 'utf8')).toBeLessThanOrEqual(watchAnchorMaxBytes)
    const emojiHead = emojiOverflow.split('\n')[0]!
    expect(Buffer.byteLength(emojiHead, 'utf8')).toBeGreaterThanOrEqual(666)

    // Oversized single newest fresh line keeps UTF-8-safe TAIL suffix via sliceUtf8Tail
    const oversizedLine = 'HEAD_IGNORE_' + '你'.repeat(200) + '_TAIL_KEEP'
    const tailOnly = appendWatchAnchorBounded(priorCjk, oversizedLine)
    expect(Buffer.byteLength(tailOnly, 'utf8')).toBeLessThanOrEqual(watchAnchorMaxBytes)
    expect(tailOnly.endsWith('_TAIL_KEEP')).toBe(true)
    expect(tailOnly).not.toContain('HEAD_IGNORE_')

    // sliceUtf8Tail and clampWatchAnchorBytes never split multi-byte sequences or surrogate pairs
    expect(sliceUtf8Tail('你abc好', 4)).toBe('c好')
    expect(sliceUtf8Tail('🚀🎉', 4)).toBe('🎉')
    expect(clampWatchAnchorBytes('🚀🎉', 5)).toBe('🚀')
  })

  it('resolves merged watch anchors with P0-4 stale_abort (with or without CAS), P1-4 preserve, and max-1 replace', () => {
    const idA: WatchQueryIdentity = {
      entityKind: 'github_repo',
      entityId: 'asg017/sqlite-vec',
      queryTemplate: 'github_latest_release',
      publicSearchQuery: null,
    }
    const idB: WatchQueryIdentity = { ...idA, entityId: 'facebook/react' }
    const privacy = { forgetRevision: 2, privacyRevision: 3, sweepPrivacyRevision: 1 }

    expect(watchQueryIdentityMatches(idA, { ...idA })).toBe(true)
    expect(watchQueryIdentityMatches(idA, idB)).toBe(false)

    // 1. stale_abort WITHOUT anchorRewrite (independent targetWatchIdentity / expectedGrantGeneration / capturedPrivacy)
    expect(resolveMergedWatchAnchor({
      existingWatchId: 'w1',
      currentAnchor: 'Prior',
      incomingAnchor: 'Fresh',
      currentIdentity: idB,
      currentGrantGeneration: 1,
      currentPrivacy: privacy,
      existingApproved: true,
      candidateUntrusted: false,
      targetWatchIdentity: idA,
      expectedGrantGeneration: 1,
      capturedPrivacy: privacy,
    })).toEqual({ mode: 'stale_abort', anchor: 'Prior' })

    expect(resolveMergedWatchAnchor({
      existingWatchId: 'w1',
      currentAnchor: 'Prior',
      incomingAnchor: 'Fresh',
      currentIdentity: idA,
      currentGrantGeneration: 2,
      currentPrivacy: privacy,
      existingApproved: true,
      candidateUntrusted: false,
      expectedGrantGeneration: 1,
      capturedPrivacy: privacy,
    })).toEqual({ mode: 'stale_abort', anchor: 'Prior' })

    expect(resolveMergedWatchAnchor({
      existingWatchId: 'w1',
      currentAnchor: 'Prior',
      incomingAnchor: 'Fresh',
      currentIdentity: idA,
      currentGrantGeneration: 1,
      currentPrivacy: { ...privacy, sweepPrivacyRevision: 2 },
      existingApproved: true,
      candidateUntrusted: false,
      capturedPrivacy: privacy,
    })).toEqual({ mode: 'stale_abort', anchor: 'Prior' })

    // 2. P1-4 preserve when untrusted candidate targets approved watch
    expect(resolveMergedWatchAnchor({
      existingWatchId: 'w1',
      currentAnchor: 'Approved Anchor',
      incomingAnchor: 'Untrusted Replacement',
      currentIdentity: idA,
      currentGrantGeneration: 1,
      currentPrivacy: privacy,
      existingApproved: true,
      candidateUntrusted: true,
      anchorRewrite: {
        targetWatchId: 'w1',
        expectedPriorAnchor: 'Approved Anchor',
        expectedIdentity: idA,
        expectedGrantGeneration: 1,
        capturedPrivacy: privacy,
        directModelNomination: true,
      },
    })).toEqual({ mode: 'preserve', anchor: 'Approved Anchor' })

    // 3. Guarded replace (all 5 guards pass, max-1-replace-per-tx)
    const replaced = new Set<string>()
    const cas = {
      targetWatchId: 'w1',
      expectedPriorAnchor: 'Old Anchor',
      expectedIdentity: idA,
      expectedGrantGeneration: 1,
      capturedPrivacy: privacy,
      directModelNomination: true,
    }
    expect(resolveMergedWatchAnchor({
      existingWatchId: 'w1',
      currentAnchor: 'Old Anchor',
      incomingAnchor: 'Synthesized Rewrite',
      currentIdentity: idA,
      currentGrantGeneration: 1,
      currentPrivacy: privacy,
      existingApproved: true,
      candidateUntrusted: false,
      anchorRewrite: cas,
      replacedWatchIds: replaced,
    })).toEqual({ mode: 'replace', anchor: 'Synthesized Rewrite' })
    expect(replaced.has('w1')).toBe(true)

    // Second merge in same tx falls back to append
    expect(resolveMergedWatchAnchor({
      existingWatchId: 'w1',
      currentAnchor: 'Synthesized Rewrite',
      incomingAnchor: 'Second Line',
      currentIdentity: idA,
      currentGrantGeneration: 1,
      currentPrivacy: privacy,
      existingApproved: true,
      candidateUntrusted: false,
      anchorRewrite: { ...cas, expectedPriorAnchor: 'Synthesized Rewrite' },
      replacedWatchIds: replaced,
    })).toEqual({ mode: 'append', anchor: 'Synthesized Rewrite\nSecond Line' })

    // Partial preview / concurrent anchor text change falls back to append
    expect(resolveMergedWatchAnchor({
      existingWatchId: 'w2',
      currentAnchor: 'Concurrent Text',
      incomingAnchor: 'New Evidence',
      currentIdentity: idA,
      currentGrantGeneration: 1,
      currentPrivacy: privacy,
      existingApproved: true,
      candidateUntrusted: false,
      anchorRewrite: { ...cas, targetWatchId: 'w2', expectedPriorAnchor: 'Different Prior' },
    })).toEqual({ mode: 'append', anchor: 'Concurrent Text\nNew Evidence' })
  })

  it('scrubs forgotten notice derived data deterministically while preserving contiguous seq', () => {
    const dir = tempDir('hch-scrub-')
    using db = openDatabase(join(dir, 'hachimi.sqlite'))
    const primaryId = initializePrimary(db, now - dayMs)
    const threadId = randomUUID()
    const { watchId } = seedGrantAndWatch(db)

    const u1 = insertTimelineMessage(db, {
      id: randomUUID(),
      sessionId: primaryId,
      role: 'user',
      text: 'Pre-notice question',
      turnId: null,
      localId: null,
      attachments: [],
      createdAtMs: now - 10_000,
    })
    const noticeText = '关注雷达 · ' + 'Secret Alpha details '.repeat(35) // > 640 bytes
    const notice = insertMessage(db, {
      id: randomUUID(),
      sessionId: primaryId,
      turnId: null,
      localId: null,
      role: 'assistant',
      text: noticeText,
      attachments: [],
      createdAtMs: now - 8_000,
    })
    const u2 = insertTimelineMessage(db, {
      id: randomUUID(),
      sessionId: primaryId,
      role: 'user',
      text: 'Post-notice question',
      turnId: null,
      localId: null,
      attachments: [],
      createdAtMs: now - 5_000,
    }, undefined, notice.id)
    expect([u1.seq, notice.seq, u2.seq]).toEqual([1, 2, 3])

    db.prepare('INSERT INTO ambient_notices (message_id, watch_id, grant_generation, fingerprint, suppressed_at_ms) VALUES (?, ?, 1, ?, ?)')
      .run(notice.id, watchId, 'fp-scrub', now - 1_000)
    db.prepare(`
      INSERT INTO delivery_outbox (id, kind, session_id, dedupe_key, payload, status, created_at_ms, next_attempt_at_ms)
      VALUES (?, 'ambient', ?, ?, '{}', 'pending', ?, ?)
    `).run(randomUUID(), primaryId, notice.id, now - 8_000, now - 8_000)

    db.prepare(`
      INSERT INTO archived_exchanges (
        user_message_id, session_id, user_seq, settled_seq, settled_order, entry_kind,
        user_excerpt, attachment_summary, assistant_excerpt, folded_in_checkpoint, settled_at_ms
      ) VALUES (?, ?, ?, ?, 1, 'heartbeat', '', '', ?, 1, ?)
    `).run(notice.id, primaryId, notice.seq, notice.seq, noticeText, now - 7_000)

    // Cold checkpoint has a 384-byte fragment that would miss 640-byte substring matching
    const fragment384 = noticeText.slice(10, 200)
    db.prepare('INSERT INTO context_checkpoints (session_id, watermark_seq, summary, updated_at_ms) VALUES (?, ?, ?, ?)')
      .run(primaryId, u2.seq, fragment384, now - 6_000)

    const tBefore = randomUUID()
    const tAfter = randomUUID()
    db.prepare(`
      INSERT INTO turns (id, session_id, user_message_id, source, title, execution_status, run_epoch, input_watermark_seq, started_at_ms, ended_at_ms)
      VALUES
        (?, ?, ?, 'router', 'before', 'completed', 'e1', ?, ?, ?),
        (?, ?, ?, 'router', 'after', 'completed', 'e1', ?, ?, ?)
    `).run(
      tBefore, primaryId, u1.id, u1.seq, now - 9_000, now - 8_500,
      tAfter, primaryId, u2.id, u2.seq, now - 5_000, now - 4_500,
    )
    db.prepare(`
      INSERT INTO turn_inputs (turn_id, instruction, attachment_ids, desktop, context)
      VALUES (?, 'q1', '[]', 0, ?), (?, 'q2', '[]', 0, ?)
    `).run(
      tBefore,
      JSON.stringify({ version: 2, checkpoint: 'Earlier safe checkpoint', history: [{ role: 'user', text: 'Pre-notice question' }], recentWorkers: [], maxSettledOrder: 0 }),
      tAfter,
      JSON.stringify({
        version: 2,
        checkpoint: fragment384,
        history: [{ id: notice.id, role: 'heartbeat', text: 'notice copy' }, { role: 'user', text: 'Post-notice question' }],
        replyTo: { id: notice.id, role: 'assistant', previewText: 'Secret Alpha', turnId: null, text: noticeText, detail: '', imageIds: [] },
        recentWorkers: [],
        maxSettledOrder: 1,
      }),
    )

    const anchorMsg = insertMessageV2(db, {
      id: randomUUID(),
      sessionId: primaryId,
      role: 'system',
      kind: 'task_thread_anchor',
      text: 'thread',
      turnId: null,
      localId: null,
      attachments: [],
      createdAtMs: now - 4_000,
    })
    db.prepare('INSERT INTO sessions (id, title, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?)')
      .run(threadId, 'Thread', now - 4_000, now - 4_000)
    const threadTurnId = randomUUID()
    db.prepare(`
      INSERT INTO turns (id, session_id, user_message_id, source, title, execution_status, run_epoch, started_at_ms)
      VALUES (?, ?, ?, 'worker', 'thread-turn', 'queued', 'e1', ?)
    `).run(threadTurnId, threadId, u2.id, now - 4_000)
    db.prepare(`
      INSERT INTO task_threads (
        session_id, primary_session_id, anchor_message_id, title, creation_key, creation_digest,
        source_message_id, inherited_context, initial_turn_id, last_active_at_ms, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, 'Thread', 'k1', 'd1', ?, ?, ?, ?, ?, ?)
    `).run(
      threadId,
      primaryId,
      String(anchorMsg.id),
      u2.id,
      JSON.stringify({
        sourceSessionId: primaryId,
        fromMessageId: u2.id,
        watermark: u2.seq,
        selected: [{ id: notice.id, text: 'Secret' }, { id: u2.id, text: 'Post-notice question' }],
        history: [{ id: notice.id, text: 'Secret' }],
      }),
      threadTurnId,
      now - 4_000,
      now - 4_000,
      now - 4_000,
    )

    scrubForgottenNoticeDerivedData(db, [notice.id])

    // Sequence preserved, notice text blanked
    const seqs = db.prepare('SELECT id, seq, text FROM messages WHERE session_id = ? ORDER BY seq ASC').all(primaryId)
    expect(seqs.slice(0, 3)).toEqual([
      { id: u1.id, seq: 1, text: 'Pre-notice question' },
      { id: notice.id, seq: 2, text: '' },
      { id: u2.id, seq: 3, text: 'Post-notice question' },
    ])
    expect(db.prepare('SELECT status FROM delivery_outbox WHERE dedupe_key = ?').get(notice.id)).toEqual({ status: 'skipped' })
    expect(db.prepare('SELECT user_excerpt, assistant_excerpt FROM archived_exchanges WHERE user_message_id = ?').get(notice.id))
      .toEqual({ user_excerpt: '', assistant_excerpt: '' })
    expect(db.prepare('SELECT 1 FROM context_checkpoints WHERE session_id = ?').get(primaryId)).toBeUndefined()

    const ctxBefore = JSON.parse(String((db.prepare('SELECT context FROM turn_inputs WHERE turn_id = ?').get(tBefore) as { context: string }).context))
    expect(ctxBefore.checkpoint).toBe('Earlier safe checkpoint')

    const ctxAfter = JSON.parse(String((db.prepare('SELECT context FROM turn_inputs WHERE turn_id = ?').get(tAfter) as { context: string }).context))
    expect(ctxAfter.replyTo).toBeUndefined()
    expect(ctxAfter.checkpoint).toBe('')
    expect(ctxAfter.history).toEqual([{ role: 'user', text: 'Post-notice question' }])

    const inherited = JSON.parse(String((db.prepare('SELECT inherited_context FROM task_threads WHERE session_id = ?').get(threadId) as { inherited_context: string }).inherited_context))
    expect(inherited.selected).toEqual([{ id: u2.id, text: 'Post-notice question' }])
    expect(inherited.history).toEqual([])
  })

  it('catches partial forget, shared-batch contamination, consumed steer, handoff contamination, and forgotten notice via isMessageForgottenOrSuppressed & isReplyDetailContaminated', () => {
    const dir = tempDir('hch-supp-pred-')
    using db = openDatabase(join(dir, 'hachimi.sqlite'))
    const sessionId = initializePrimary(db, now - dayMs)
    const { watchId } = seedGrantAndWatch(db)

    const cleanUser = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'user', text: 'Ordinary unsettled clean prompt',
      turnId: null, localId: null, attachments: [], createdAtMs: now - 10_000,
    })
    const batchCleanUser = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'user', text: 'Clean batch sibling',
      turnId: null, localId: null, attachments: [], createdAtMs: now - 9_000,
    })
    const batchForgottenUser = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'user', text: 'Partial secret Topaz-1 and clean part',
      turnId: null, localId: null, attachments: [], createdAtMs: now - 8_000,
    })
    const steerRoot = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'user', text: 'Clean steer root',
      turnId: null, localId: null, attachments: [], createdAtMs: now - 7_000,
    })
    const steerMsg = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'user', text: 'Consumed steer secret Ruby-9',
      turnId: null, localId: null, attachments: [], createdAtMs: now - 6_500,
    })
    for (const m of [cleanUser, batchCleanUser, batchForgottenUser, steerRoot, steerMsg]) {
      recordHumanMemoryMessage(db, m.id)
    }

    const batchLeaderTurn = randomUUID()
    const batchMemberTurn = randomUUID()
    const steerTurn1 = randomUUID()
    const steerTurn2 = randomUUID()
    db.prepare(`
      INSERT INTO turns (id, session_id, user_message_id, parent_turn_id, source, title, execution_status, run_epoch, started_at_ms, ended_at_ms)
      VALUES
        (?, ?, ?, NULL, 'router', 'batch', 'completed', 'e1', ?, ?),
        (?, ?, ?, NULL, 'router', 'batch-member', 'completed', 'e1', ?, ?),
        (?, ?, ?, NULL, 'worker', 'steer1', 'cancelled', 'e1', ?, ?),
        (?, ?, ?, ?, 'worker', 'steer2', 'completed', 'e1', ?, ?)
    `).run(
      batchLeaderTurn, sessionId, batchCleanUser.id, now - 8_000, now - 7_500,
      batchMemberTurn, sessionId, batchForgottenUser.id, now - 8_000, now - 7_500,
      steerTurn1, sessionId, steerRoot.id, now - 7_000, now - 6_800,
      steerTurn2, sessionId, steerRoot.id, steerTurn1, now - 6_500, now - 6_000,
    )
    const batchAssistant = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'assistant', text: 'Shared batch reply',
      turnId: batchLeaderTurn, localId: null, attachments: [], createdAtMs: now - 7_500,
    })
    db.prepare('INSERT INTO router_batches (leader_id, high_seq, max_settled_order, prompt_started, reply_id) VALUES (?, ?, 1, 1, ?)')
      .run(batchLeaderTurn, batchForgottenUser.seq, batchAssistant.id)
    db.prepare(`
      INSERT INTO router_batch_members (turn_id, message_id, leader_id, seq)
      VALUES (?, ?, ?, ?), (?, ?, ?, ?)
    `).run(
      batchLeaderTurn, batchCleanUser.id, batchLeaderTurn, batchCleanUser.seq,
      batchMemberTurn, batchForgottenUser.id, batchLeaderTurn, batchForgottenUser.seq,
    )
    db.prepare(`
      INSERT INTO steer_queue (id, target_turn_id, expected_generation, instruction, kind, status, successor_turn_id, created_at_ms, updated_at_ms, source_message_seq, source_message_id)
      VALUES (?, ?, 1, 'Consumed steer secret Ruby-9', 'append', 'consumed', ?, ?, ?, ?, ?)
    `).run(randomUUID(), steerTurn1, steerTurn2, now - 6_500, now - 6_400, steerMsg.seq, steerMsg.id)

    const noticeMsg = insertMessage(db, {
      id: randomUUID(), sessionId, turnId: null, localId: null, role: 'assistant',
      text: '关注雷达 · Notice to suppress', attachments: [], createdAtMs: now - 5_000,
    })
    db.prepare('INSERT INTO ambient_notices (message_id, watch_id, grant_generation, fingerprint, suppressed_at_ms) VALUES (?, ?, 1, ?, ?)')
      .run(noticeMsg.id, watchId, 'fp-suppressed', now - 1_000)

    // Partial forget on batchForgottenUser (keep another item active on the same message) and forget steerMsg
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'topaz1', content: 'Topaz-1', sourceMessageIds: [batchForgottenUser.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'clean_part', content: 'Clean part', sourceMessageIds: [batchForgottenUser.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'ruby9', content: 'Ruby-9', sourceMessageIds: [steerMsg.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 2_000, redact: (t) => t, author: { kind: 'dream' } })

    const topazId = String((db.prepare("SELECT id FROM memory_items WHERE fact_key = 'topaz1'").get() as { id: string }).id)
    const rubyId = String((db.prepare("SELECT id FROM memory_items WHERE fact_key = 'ruby9'").get() as { id: string }).id)
    forgetMemoryItem(db, topazId, now - 1_500)
    forgetMemoryItem(db, rubyId, now - 1_400)

    // Ordinary unsettled clean message -> NOT suppressed, detail NOT contaminated
    expect(isMessageForgottenOrSuppressed(db, cleanUser.id)).toBe(false)
    expect(isReplyDetailContaminated(db, sessionId, cleanUser.id)).toBe(false)

    // Partial forget & consumed steer root & shared batch assistant & suppressed notice
    expect(isMessageForgottenOrSuppressed(db, batchForgottenUser.id)).toBe(true)
    expect(isMessageForgottenOrSuppressed(db, steerRoot.id)).toBe(true)
    expect(isMessageForgottenOrSuppressed(db, batchAssistant.id)).toBe(true)
    expect(isMessageForgottenOrSuppressed(db, noticeMsg.id)).toBe(true)

    // Clean sibling in contaminated shared batch: message itself is clean, detail IS contaminated
    expect(isMessageForgottenOrSuppressed(db, batchCleanUser.id)).toBe(false)
    expect(isReplyDetailContaminated(db, sessionId, batchCleanUser.id)).toBe(true)
    expect(anyForgottenSessionMessageIds(db, sessionId).has(batchForgottenUser.id)).toBe(true)

    // sanitizeInheritedContext drops contaminated entries
    const sanitized = sanitizeInheritedContext(db, JSON.stringify({
      sourceSessionId: sessionId,
      fromMessageId: cleanUser.id,
      watermark: noticeMsg.seq,
      selected: [{ id: noticeMsg.id, text: 'bad' }, { id: cleanUser.id, text: 'ok' }],
      history: [{ id: batchAssistant.id, text: 'bad reply' }],
    }))
    expect(JSON.parse(sanitized!)).toEqual({
      sourceSessionId: sessionId,
      fromMessageId: cleanUser.id,
      watermark: noticeMsg.seq,
      selected: [{ id: cleanUser.id, text: 'ok' }],
      history: [],
    })
  })

  it('reads patrol prior alerts cleanly, redacts full text BEFORE 240B clamp, and retires notices collision-free', () => {
    const dir = tempDir('hch-patrol-ctx-')
    using db = openDatabase(join(dir, 'hachimi.sqlite'))
    const sessionId = initializePrimary(db, now - dayMs)
    const { watchId } = seedGrantAndWatch(db)

    // Privacy capture & drift detection
    const priv1 = captureAmbientPrivacy(db)
    expect(isAmbientPrivacyCurrent(db, priv1)).toBe(true)
    saveState(db, 'chat_forget_sweep_privacy_revision', '9')
    expect(isAmbientPrivacyCurrent(db, priv1)).toBe(false)

    // Effective first-poll invariants & non-blank snapshot text
    expect(isEffectiveFirstPollWatch({ connectorKind: 'chat', sourceObjectId: 'chat:1', rawFirstPollPolicy: 'check_once' })).toBe(true)
    expect(isEffectiveFirstPollWatch({ connectorKind: 'chat', sourceObjectId: 'workbench:1', rawFirstPollPolicy: 'check_once' })).toBe(false)
    expect(isEffectiveFirstPollWatch({ connectorKind: 'composio', sourceObjectId: 'obj:1', rawFirstPollPolicy: 'check_once' })).toBe(false)
    expect(isEffectiveFirstPollWatch({ connectorKind: 'chat', sourceObjectId: 'chat:1', rawFirstPollPolicy: 'baseline_only' })).toBe(false)
    expect(isNonBlankSnapshotText('  \n\u3000 ')).toBe(false)
    expect(isNonBlankSnapshotText('Release v0.1.8')).toBe(true)

    const retiredNotice = insertMessage(db, {
      id: randomUUID(), sessionId, turnId: null, localId: null, role: 'assistant',
      text: '关注雷达 · Old pre-requery alert', attachments: [], createdAtMs: now - 50_000,
    })
    const n1 = insertMessage(db, {
      id: randomUUID(), sessionId, turnId: null, localId: null, role: 'assistant',
      text: '关注雷达 · First alert with clean follow-up', attachments: [], createdAtMs: now - 40_000,
    })
    const n1CleanReply = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'user', text: 'Thanks, checking it!',
      turnId: null, localId: null, attachments: [], createdAtMs: now - 39_000,
    }, undefined, n1.id)
    const n2 = insertMessage(db, {
      id: randomUUID(), sessionId, turnId: null, localId: null, role: 'assistant',
      text: '关注雷达 · Second alert with forgotten follow-up', attachments: [], createdAtMs: now - 30_000,
    })
    const n2ForgottenReply = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'user', text: 'Forgotten secret Sapphire-42',
      turnId: null, localId: null, attachments: [], createdAtMs: now - 29_000,
    }, undefined, n2.id)
    const n3 = insertMessage(db, {
      id: randomUUID(), sessionId, turnId: null, localId: null, role: 'assistant',
      text: '关注雷达 · ' + 'A'.repeat(250) + ' SECRET_TOKEN_PAST_240B', attachments: [], createdAtMs: now - 20_000,
    })
    const nSuppressed = insertMessage(db, {
      id: randomUUID(), sessionId, turnId: null, localId: null, role: 'assistant',
      text: '关注雷达 · Suppressed alert', attachments: [], createdAtMs: now - 10_000,
    })

    recordHumanMemoryMessage(db, n1CleanReply.id)
    recordHumanMemoryMessage(db, n2ForgottenReply.id)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'sapphire42', content: 'Sapphire-42', sourceMessageIds: [n2ForgottenReply.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 5_000, redact: (t) => t, author: { kind: 'dream' } })
    const sapId = String((db.prepare("SELECT id FROM memory_items WHERE fact_key = 'sapphire42'").get() as { id: string }).id)
    forgetMemoryItem(db, sapId, now - 4_000)

    db.prepare(`
      INSERT INTO ambient_notices (message_id, watch_id, grant_generation, fingerprint, suppressed_at_ms)
      VALUES
        (?, ?, 1, 'retired:old:fp0', NULL),
        (?, ?, 1, 'fp1', NULL),
        (?, ?, 1, 'fp2', NULL),
        (?, ?, 1, 'fp3', NULL),
        (?, ?, 1, 'fp4', ?)
    `).run(
      retiredNotice.id, watchId,
      n1.id, watchId,
      n2.id, watchId,
      n3.id, watchId,
      nSuppressed.id, watchId, now - 2_000,
    )

    // Verify suppressedAmbientNoticeFilter matches suppressed notices
    const visibleIds = db.prepare(`
      SELECT m.id FROM messages m WHERE m.session_id = ? AND m.turn_id IS NULL ${suppressedAmbientNoticeFilter('m')}
    `).all(sessionId).map((r) => String(r.id))
    expect(visibleIds).not.toContain(nSuppressed.id)
    expect(visibleIds).toContain(n1.id)

    // readPatrolPriorAlerts returns chronological non-retired, non-suppressed alerts with untruncated rawText
    const rawAlerts = readPatrolPriorAlerts(db, watchId, 1, 3)
    expect(rawAlerts.map((a) => a.messageId)).toEqual([n1.id, n2.id, n3.id])
    expect(rawAlerts[0]!.userFollowedUp).toBe(true)
    expect(rawAlerts[1]!.userFollowedUp).toBe(false) // forgotten reply MUST NOT count!
    expect(rawAlerts[2]!.rawText).toContain('SECRET_TOKEN_PAST_240B')

    // Redaction runs on full rawText BEFORE 240B truncation (verify via buildPatrolCompareContext & sanitizePriorAlertSummary)
    let seenFullText = false
    const redactSpy = (text: string) => {
      if (text.includes('SECRET_TOKEN_PAST_240B')) seenFullText = true
      return text.replace(/SECRET_TOKEN_PAST_240B/g, '[已隐藏]')
    }
    const ctx = buildPatrolCompareContext(db, {
      watchId,
      grantGeneration: 1,
      connectorKind: 'chat',
      sourceObjectId: 'chat:1',
      rawFirstPollPolicy: 'check_once',
      hasPriorSnapshot: false,
      redact: redactSpy,
    })
    expect(seenFullText).toBe(true)
    expect(ctx.firstPollCheck).toBe(true)
    expect(ctx.priorAlerts).toHaveLength(3)
    expect(Buffer.byteLength(ctx.priorAlerts![2]!.summary, 'utf8')).toBeLessThanOrEqual(patrolPriorAlertSummaryMaxBytes)
    expect(sanitizePriorAlertSummary('关注雷达 · prefix SECRET_X', (s) => s.replace('SECRET_X', '[MASKED]')))
      .toBe('prefix [MASKED]')

    // retireWatchNoticesForRequery skips pending outbox, is collision-free & idempotent, and retains provenance
    db.prepare(`
      INSERT INTO delivery_outbox (id, kind, session_id, dedupe_key, payload, status, created_at_ms, next_attempt_at_ms)
      VALUES (?, 'ambient', ?, ?, '{}', 'pending', ?, ?)
    `).run(randomUUID(), sessionId, n1.id, now, now)

    expect(retireWatchNoticesForRequery(db, watchId, now)).toBe(4) // fp1, fp2, fp3, fp4 (not already-retired fp0)
    expect(retireWatchNoticesForRequery(db, watchId, now)).toBe(0) // idempotent
    expect(db.prepare('SELECT status FROM delivery_outbox WHERE dedupe_key = ?').get(n1.id)).toEqual({ status: 'skipped' })
    expect(readPatrolPriorAlerts(db, watchId, 1, 3)).toEqual([])

    // Allows reusing old fingerprint after requery without UNIQUE collision, and retains provenance for all notices
    const postRequeryNotice = insertMessage(db, {
      id: randomUUID(), sessionId, turnId: null, localId: null, role: 'assistant',
      text: '关注雷达 · Post requery notice', attachments: [], createdAtMs: now + 1000,
    })
    db.prepare('INSERT INTO ambient_notices (message_id, watch_id, grant_generation, fingerprint) VALUES (?, ?, 1, ?)')
      .run(postRequeryNotice.id, watchId, 'fp1')
    expect(db.prepare('SELECT count(*) AS cnt FROM ambient_notices WHERE watch_id = ?').get(watchId)?.cnt).toBe(6)
  })
})
