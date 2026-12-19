import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChatDreamDeps } from '../src/services/chat-dream-forget-sweep.ts'
import { ambientWatches, changeWatch, commitAmbientPage, resolveAmbientWatch } from '../src/db/ambient-watch.ts'
import { evictOldestInferredChatWatch, isCandidateTopicKeySuppressed } from '../src/db/ambient-watch-chat.ts'
import { ambientGrants, changeAmbientGrant, getAmbientGrant, readChatRadarDecisionRevision, reconcileAmbientSources } from '../src/db/ambient.ts'
import {
  collectChatDreamCorpus,
  commitChatFastWatches,
  commitChatRadarDream,
  listVisibleChatCandidatesForDream,
} from '../src/db/chat-dream-radar.ts'
import { hashChatTopicKey } from '../src/db/chat-dream-topic-hash.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { latestForgetRevision } from '../src/db/memory-forget-chain.ts'
import { memoryRevision, readMemory, readTieredMemory, recordHumanMemoryMessage } from '../src/db/memory-items.ts'
import {
  applyObservationCommitOps,
  forgetMemoryObservationInTx,
  maxChatRadarObservations,
  readPendingObservationsForForgetSweep,
  stripDeferredBudgetMarker,
  verifyObservationPromotionsBeforeNonForgetEdits,
} from '../src/db/memory-observations.ts'
import { isMemoryPressureReliefNeeded } from '../src/db/memory-tier-helpers.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { CHAT_AMBIENT_GRANT_ID } from '../src/db/migration-chat-dream-radar.ts'
import { memoryTiersVersion } from '../src/db/migration-memory-tiers.ts'
import { latestVersion } from '../src/db/migrations.ts'
import { watchLifecycleBoundarySchemaAvailable, watchLifecycleBoundaryVersion } from '../src/db/migration-watch-lifecycle-boundary.ts'
import { insertTimelineMessage } from '../src/db/sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { memoryLimits } from '../src/memory-format.ts'
import { createAttemptTelemetryBuffer } from '../src/memory-pipeline-telemetry.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { planPublicSearch } from '../src/services/ambient-query.ts'
import { sweepForgottenChatRadar } from '../src/services/chat-dream-forget-sweep.ts'
import { runChatRadarDream } from '../src/services/chat-dream-radar.ts'
import { filterGuardedObservationOps, verifyPendingRadarObservations } from '../src/services/memory-observations.ts'
import { runDream } from '../src/services/memory-dream.ts'

const baseNow = Date.parse('2026-12-18T12:00:00Z')
const hourMs = 3_600_000
const dayMs = 86_400_000
const redact = (s: string) => s
const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function createReadyVault(dir: string) {
  const keysPath = join(dir, 'keys.json')
  writeFileSync(keysPath, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o600 })
  return createVaultStore(dir, keysPath)
}

function addHumanTurn(
  db: ReturnType<typeof openDatabase>,
  sessionId: string,
  text: string,
  createdAtMs: number,
  options?: { reviewed?: boolean },
) {
  const userId = randomUUID()
  const turnId = randomUUID()
  const msg = insertTimelineMessage(db, {
    id: userId,
    sessionId,
    role: 'user',
    text,
    turnId: null,
    localId: null,
    attachments: [],
    createdAtMs,
  })
  db.prepare(`
    INSERT INTO turns (id, session_id, user_message_id, execution_status, run_epoch, started_at_ms, ended_at_ms)
    VALUES (?, ?, ?, 'completed', 'test-epoch', ?, ?)
  `).run(turnId, sessionId, userId, createdAtMs, createdAtMs)
  db.prepare('UPDATE messages SET turn_id = ? WHERE id = ?').run(turnId, userId)
  recordHumanMemoryMessage(db, userId)
  if (options?.reviewed !== false) {
    const maxSeq = Number(db.prepare('SELECT max(seq) AS seq FROM messages WHERE session_id = ?').get(sessionId)?.seq ?? msg.seq)
    db.prepare('UPDATE memory_review_watermarks SET reviewed_through_seq = max(reviewed_through_seq, ?) WHERE session_id = ?')
      .run(maxSeq, sessionId)
  }
  return msg
}

function makePlan(
  topic: string,
  query: string,
  overrides?: Partial<{ mergeIntoWatchId: string; entityId: string; userContextAnchor: string; linkToWatchId: string; linkReason: string }>,
) {
  const planned = planPublicSearch('topic', query)!
  return {
    kind: 'unanswered_question' as const,
    title: topic,
    ...planned,
    entityId: overrides?.entityId ?? planned.entityId,
    userContextAnchor: overrides?.userContextAnchor ?? topic,
    ...(overrides?.mergeIntoWatchId && { mergeIntoWatchId: overrides.mergeIntoWatchId }),
    ...(overrides?.linkToWatchId && { linkToWatchId: overrides.linkToWatchId }),
    ...(overrides?.linkReason && { linkReason: overrides.linkReason }),
  }
}

function snapshotFor(db: ReturnType<typeof openDatabase>, now: number, semanticTimeZone?: string) {
  const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!
  const visible = listVisibleChatCandidatesForDream(db, now)
  return {
    chatGrantGeneration: grant.grantGeneration,
    forgetRevision: latestForgetRevision(db),
    decisionRevision: readChatRadarDecisionRevision(db),
    memoryRevision: memoryRevision(db),
    groups: collectChatDreamCorpus(db, now, semanticTimeZone),
    visibleCandidateSnapshot: new Map(visible.map((c) => [c.id, { updatedAtMs: c.updatedAtMs, topicKey: c.topicKey, status: c.status }])),
  }
}

function watchSourceMsgIds(db: ReturnType<typeof openDatabase>, watchId: string): string[] {
  return (db.prepare('SELECT source_object_id FROM watch_sources WHERE watch_id = ? ORDER BY source_object_id ASC')
    .all(watchId) as Array<{ source_object_id: string }>)
    .map((r) => String(r.source_object_id).replace(/^chat_msg:/u, ''))
}

function fillCoreMemoryToCapacity(db: ReturnType<typeof openDatabase>, targetRatio = 0.96, now = baseNow) {
  const targetBytes = Math.ceil(memoryLimits.memory * targetRatio)
  let idx = 0
  while ((readTieredMemory(db).budgets?.memory.usedBytes ?? 0) < targetBytes) {
    const remaining = targetBytes - (readTieredMemory(db).budgets?.memory.usedBytes ?? 0)
    const contentLen = Math.min(460, Math.max(80, remaining + 40))
    const label = `Core fact ${String(idx++).padStart(2, '0')} `
    const content = label + 'x'.repeat(Math.max(10, contentLen - label.length))
    const res = commitMemoryEdits(
      db,
      [{ op: 'add', bucket: 'memory', category: 'ongoing_fact', content }],
      { snapshotRevision: readMemory(db).revision, now: now - 500_000 + idx, author: { kind: 'router' }, redact },
    )
    if (res.applied === 0) break
  }
}

function noopChannel(): ChatDreamDeps['channel'] {
  return {
    available: () => true,
    async infer(_tier, prompt) {
      const jsonIdx = prompt.lastIndexOf('\n{')
      if (jsonIdx !== -1) {
        try {
          const payload = JSON.parse(prompt.slice(jsonIdx + 1)) as { candidates?: Array<{ index: number }> }
          if (Array.isArray(payload.candidates) && payload.candidates.every((c) => typeof c.index === 'number')) {
            return JSON.stringify({
              results: payload.candidates.map((c) => ({ index: c.index, matchedGuardIds: [] })),
            })
          }
        } catch {
          // ignore
        }
      }
      return JSON.stringify({ matchedWatchIds: [], matchedCandidateIds: [], matchedExchangeIds: [] })
    },
  }
}

describe('B1 Watch Lifecycle & Provenance Regressions (10 cases)', () => {
  it('B1-1: resolved watch + single casual mention (E2) creates 0 watches and resets candidate to active [m2]', () => {
    using db = openDatabase(':memory:')
    const t1 = baseNow - 2 * dayMs
    const tRes = baseNow - dayMs
    const t2 = baseNow - hourMs
    const sessionId = initializePrimary(db, t1 - hourMs)

    const m1 = addHumanTurn(db, sessionId, 'Track sqlite-vec release updates', t1)
    const fast = commitChatFastWatches(db, {
      chatGrantGeneration: 1,
      forgetRevision: 0,
      decisionRevision: 0,
    }, {
      watches: [{
        topicKey: 'topic:sqlite-vec',
        basis: 'explicit_tracking_request',
        plan: makePlan('sqlite-vec', 'sqlite-vec release'),
        evidenceMessageIds: [m1.id],
        lastEvidenceAtMs: t1,
        episodeKeys: [`${sessionId}:2026-12-16:0`],
      }],
      resolutions: [],
      now: t1 + 1000,
    })
    expect(fast.watchesCreated).toBe(1)
    const w1Id = ambientWatches(db, t1 + 1000)[0]!.id

    const mRes = addHumanTurn(db, sessionId, 'No need to track sqlite-vec anymore', tRes)
    const resCommit = commitChatFastWatches(db, {
      chatGrantGeneration: 1,
      forgetRevision: 0,
      decisionRevision: 0,
    }, {
      watches: [],
      resolutions: [{ watchId: w1Id, basis: 'explicit_resolution', evidenceMessageIds: [mRes.id] }],
      now: tRes + 1000,
    })
    expect(resCommit.watchesResolved).toBe(1)
    db.prepare('UPDATE memory_review_watermarks SET radar_dreamed_through_seq = ? WHERE session_id = ?').run(mRes.seq, sessionId)

    const m2 = addHumanTurn(db, sessionId, 'Saw a casual mention of sqlite-vec in a blog', t2)
    const dream = commitChatRadarDream(db, snapshotFor(db, t2 + 1000), {
      candidates: [{
        topicKey: 'topic:sqlite-vec',
        title: 'sqlite-vec',
        anchor: 'Casual mention',
        entityKind: 'topic',
        entityId: 'sqlite-vec release',
        publicSearchQuery: 'sqlite-vec release',
        basis: 'independent_recurring_interest',
        evidenceMessageIds: [m2.id],
        shouldSaveInterestMemory: false,
        shouldTrackPublicWatch: true,
        watchPlan: makePlan('sqlite-vec', 'sqlite-vec release'),
      }],
      memoryEdits: [],
      resolutions: [],
      now: t2 + 1000,
      redact,
    })
    expect(dream.status).toBe('committed')
    expect(dream.watchesCreated).toBe(0)
    expect(ambientWatches(db, t2 + 1000)).toHaveLength(0)

    const cand = db.prepare("SELECT status, evidence_message_ids_json FROM chat_interest_candidates WHERE topic_key = 'topic:sqlite-vec'")
      .get() as { status: string; evidence_message_ids_json: string }
    expect(cand.status).toBe('active')
    expect(JSON.parse(cand.evidence_message_ids_json)).toEqual([m2.id])
    expect(db.prepare('SELECT status FROM watch_items WHERE id = ?').get(w1Id)).toEqual({ status: 'resolved' })
  })

  it('B1-2: resolved watch + explicit re-track in fresh post-resolution message (E2) creates W2 with ONLY [m2] in watch_sources', () => {
    using db = openDatabase(':memory:')
    const t1 = baseNow - 2 * dayMs
    const tRes = baseNow - dayMs
    const t2 = baseNow - hourMs
    const sessionId = initializePrimary(db, t1 - hourMs)

    const m1 = addHumanTurn(db, sessionId, 'Track bun v1.4 release', t1)
    commitChatFastWatches(db, { chatGrantGeneration: 1, forgetRevision: 0, decisionRevision: 0 }, {
      watches: [{
        topicKey: 'topic:bun',
        basis: 'explicit_tracking_request',
        plan: makePlan('bun 1.4', 'bun v1.4 release'),
        evidenceMessageIds: [m1.id],
        lastEvidenceAtMs: t1,
        episodeKeys: [`${sessionId}:2026-12-16:0`],
      }],
      resolutions: [],
      now: t1 + 500,
    })
    const w1Id = ambientWatches(db, t1 + 500)[0]!.id
    const mRes = addHumanTurn(db, sessionId, 'Stop tracking bun', tRes)
    commitChatFastWatches(db, { chatGrantGeneration: 1, forgetRevision: 0, decisionRevision: 0 }, {
      watches: [],
      resolutions: [{ watchId: w1Id, basis: 'explicit_resolution', evidenceMessageIds: [mRes.id] }],
      now: tRes + 500,
    })
    db.prepare('UPDATE memory_review_watermarks SET radar_dreamed_through_seq = ? WHERE session_id = ?').run(mRes.seq, sessionId)

    const m2 = addHumanTurn(db, sessionId, 'Actually please track bun v1.4 release again', t2)
    const dream = commitChatRadarDream(db, snapshotFor(db, t2 + 500), {
      candidates: [{
        topicKey: 'topic:bun',
        title: 'bun 1.4',
        anchor: 'Re-track bun',
        entityKind: 'topic',
        entityId: 'bun v1.4 release',
        publicSearchQuery: 'bun v1.4 release',
        basis: 'explicit_tracking_request',
        evidenceMessageIds: [m2.id],
        shouldSaveInterestMemory: false,
        shouldTrackPublicWatch: true,
        watchPlan: makePlan('bun 1.4', 'bun v1.4 release'),
      }],
      memoryEdits: [],
      resolutions: [],
      now: t2 + 500,
      redact,
    })
    expect(dream.watchesCreated).toBe(1)
    const active = ambientWatches(db, t2 + 500)
    expect(active).toHaveLength(1)
    expect(active[0]!.id).not.toBe(w1Id)
    expect(watchSourceMsgIds(db, active[0]!.id)).toEqual([m2.id])
  })

  it('B1-3: active unambiguously-owned watch reinforcement (E2) merges into W1 retaining E1+E2 & promoted_watch', () => {
    using db = openDatabase(':memory:')
    const t1 = baseNow - 2 * dayMs
    const t2 = baseNow - hourMs
    const sessionId = initializePrimary(db, t1 - hourMs)

    const m1 = addHumanTurn(db, sessionId, 'Track deno v3 release', t1)
    commitChatFastWatches(db, { chatGrantGeneration: 1, forgetRevision: 0, decisionRevision: 0 }, {
      watches: [{
        topicKey: 'topic:deno',
        basis: 'explicit_tracking_request',
        plan: makePlan('deno v3', 'deno v3 release'),
        evidenceMessageIds: [m1.id],
        lastEvidenceAtMs: t1,
        episodeKeys: [`${sessionId}:2026-12-16:0`],
      }],
      resolutions: [],
      now: t1 + 500,
    })
    const w1Id = ambientWatches(db, t1 + 500)[0]!.id
    db.prepare('UPDATE memory_review_watermarks SET radar_dreamed_through_seq = ? WHERE session_id = ?').run(m1.seq, sessionId)

    const m2 = addHumanTurn(db, sessionId, 'Any updates on deno v3 release?', t2)
    const dream = commitChatRadarDream(db, snapshotFor(db, t2 + 500), {
      candidates: [{
        topicKey: 'topic:deno',
        title: 'deno v3',
        anchor: 'Follow-up on deno v3',
        entityKind: 'topic',
        entityId: 'deno v3 release',
        publicSearchQuery: 'deno v3 release',
        basis: 'existing_watch_reinforcement',
        evidenceMessageIds: [m2.id],
        shouldSaveInterestMemory: false,
        shouldTrackPublicWatch: true,
        watchPlan: makePlan('deno v3', 'deno v3 release', { mergeIntoWatchId: w1Id }),
      }],
      memoryEdits: [],
      resolutions: [],
      now: t2 + 500,
      redact,
    })
    expect(dream.watchesMerged).toBe(1)
    expect(dream.watchesCreated).toBe(0)
    expect(watchSourceMsgIds(db, w1Id)).toEqual([m1.id, m2.id].sort())
    const cand = db.prepare("SELECT status, evidence_message_ids_json FROM chat_interest_candidates WHERE topic_key = 'topic:deno'")
      .get() as { status: string; evidence_message_ids_json: string }
    expect(cand.status).toBe('promoted_watch')
    expect(JSON.parse(cand.evidence_message_ids_json)).toEqual([m1.id, m2.id])
  })

  it('B1-4: zero boundary drift between t_res_msg and commit_now + Asia/Shanghai semantic-timezone episode parity', () => {
    using db = openDatabase(':memory:')
    const t1 = Date.parse('2026-12-17T10:00:00Z')
    const tResMsg = Date.parse('2026-12-18T10:00:00Z')
    const tCommitRes = Date.parse('2026-12-18T12:00:00Z')
    const t2a = Date.parse('2026-12-18T11:00:00Z') // strictly between tResMsg and tCommitRes!
    // Same Asia/Shanghai day (2026-12-19 07:50 CST & 08:10 CST), DIFFERENT UTC days (2026-12-18 vs 2026-12-19):
    const tSh1 = Date.parse('2026-12-18T23:50:00Z')
    const tSh2 = Date.parse('2026-12-19T00:10:00Z')

    const sessionId = initializePrimary(db, t1 - hourMs)
    const m1 = addHumanTurn(db, sessionId, 'Track duckdb v2', t1)
    commitChatFastWatches(db, { chatGrantGeneration: 1, forgetRevision: 0, decisionRevision: 0 }, {
      watches: [{
        topicKey: 'topic:duckdb',
        basis: 'explicit_tracking_request',
        plan: makePlan('duckdb v2', 'duckdb v2 release'),
        evidenceMessageIds: [m1.id],
        lastEvidenceAtMs: t1,
        episodeKeys: [`${sessionId}:2026-12-17:0`],
      }],
      resolutions: [],
      now: t1 + 1000,
    })
    const w1Id = ambientWatches(db, t1 + 1000)[0]!.id
    const mRes = addHumanTurn(db, sessionId, 'Resolved duckdb v2', tResMsg)
    commitChatFastWatches(db, { chatGrantGeneration: 1, forgetRevision: 0, decisionRevision: 0 }, {
      watches: [],
      resolutions: [{ watchId: w1Id, basis: 'explicit_resolution', evidenceMessageIds: [mRes.id] }],
      now: tCommitRes,
    })
    expect((db.prepare('SELECT resolved_boundary_ms FROM watch_items WHERE id = ?').get(w1Id) as { resolved_boundary_ms: number }).resolved_boundary_ms).toBe(tResMsg)
    db.prepare('UPDATE memory_review_watermarks SET radar_dreamed_through_seq = ? WHERE session_id = ?').run(mRes.seq, sessionId)

    // E2 message at t2a (between tResMsg and tCommitRes) MUST pass in E2 (no drift)
    // AND mSh1 persists on polars so in dream3 (after watermark advances past mSh1), mSh1 is reconstructed from DB!
    const m2a = addHumanTurn(db, sessionId, 'Actually check duckdb v2 again', t2a)
    const mSh1 = addHumanTurn(db, sessionId, 'Mentioned polars once before UTC midnight', tSh1)
    const dream2 = commitChatRadarDream(db, snapshotFor(db, tSh1 + 5000, 'Asia/Shanghai'), {
      candidates: [
        {
          topicKey: 'topic:duckdb',
          title: 'duckdb v2',
          anchor: 'Re-interest',
          entityKind: 'topic',
          entityId: 'duckdb v2 release',
          publicSearchQuery: 'duckdb v2 release',
          basis: 'explicit_tracking_request',
          evidenceMessageIds: [m2a.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: false,
        },
        {
          topicKey: 'topic:polars',
          title: 'polars',
          anchor: 'Before UTC midnight',
          entityKind: 'topic',
          entityId: 'polars release',
          publicSearchQuery: 'polars release',
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [mSh1.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: true,
          watchPlan: makePlan('polars', 'polars release'),
        },
      ],
      memoryEdits: [],
      resolutions: [],
      now: tSh1 + 5000,
      redact,
      semanticTimeZone: 'Asia/Shanghai',
    })
    expect(dream2.status).toBe('committed')
    expect(dream2.watchesCreated).toBe(0)

    // E3: m2a carried over + m2b still passes in E3 creating W2 with BOTH [m2a, m2b] in watch_sources!
    // mSh2 (2026-12-19 00:10Z = same Shanghai day as mSh1!) reconstructs mSh1 from DB via semanticTimeZone -> still 1 Shanghai episode -> 0 watch!
    const m2b = addHumanTurn(db, sessionId, 'Please track duckdb v2 release now', tSh2 - 5000)
    const mSh2 = addHumanTurn(db, sessionId, 'Mentioned polars again after UTC midnight', tSh2)
    const snap3 = snapshotFor(db, tSh2 + 5000, 'Asia/Shanghai')
    expect(snap3.groups.flatMap((g) => g.messages).some((m) => m.id === mSh1.id)).toBe(false)
    const dream3 = commitChatRadarDream(db, snap3, {
      candidates: [
        {
          topicKey: 'topic:duckdb',
          title: 'duckdb v2',
          anchor: 'Re-track in E3',
          entityKind: 'topic',
          entityId: 'duckdb v2 release',
          publicSearchQuery: 'duckdb v2 release',
          basis: 'explicit_tracking_request',
          evidenceMessageIds: [m2b.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: true,
          watchPlan: makePlan('duckdb v2', 'duckdb v2 release'),
        },
        {
          topicKey: 'topic:polars',
          title: 'polars',
          anchor: 'Same Shanghai day',
          entityKind: 'topic',
          entityId: 'polars release',
          publicSearchQuery: 'polars release',
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [mSh2.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: true,
          watchPlan: makePlan('polars', 'polars release'),
        },
      ],
      memoryEdits: [],
      resolutions: [],
      now: tSh2 + 5000,
      redact,
      semanticTimeZone: 'Asia/Shanghai',
    })
    expect(dream3.watchesCreated).toBe(1) // duckdb W2 created, polars NOT promoted (only 1 Shanghai episode!)
    const watches = ambientWatches(db, tSh2 + 5000)
    expect(watches.map((w) => w.publicSearchQuery)).toEqual(['duckdb v2 release'])
    expect(watchSourceMsgIds(db, watches[0]!.id)).toEqual([m2a.id, m2b.id].sort())
  })

  it('B1-5: pre-existing v48 resolved watch backward compatibility on BOTH migrated v48->v49 AND raw unmigrated v48 DB', () => {
    const dir = tempDir('hch-v48-backcompat-')
    const migratedPath = join(dir, 'migrated.sqlite')
    const rawV48Path = join(dir, 'raw-v48.sqlite')

    const seedV48 = (dbPath: string) => {
      using v48 = openDatabase(dbPath, memoryTiersVersion)
      const sessionId = initializePrimary(v48, 50)
      const m1 = addHumanTurn(v48, sessionId, 'Track zig 0.14', 100)
      const mPreUncited = addHumanTurn(v48, sessionId, 'Please track zig 0.14 (uncited pre-res)', 200)
      v48.prepare('UPDATE memory_review_watermarks SET radar_dreamed_through_seq = ? WHERE session_id = ?').run(m1.seq, sessionId)

      const wId = randomUUID()
      const plan = makePlan('zig 0.14', 'zig 0.14 release')
      v48.prepare(`
        INSERT INTO watch_items (
          id, source_grant_id, source_object_id, source_object_version, grant_generation,
          kind, title, user_context_anchor, entity_kind, entity_id, query_template,
          resolved_public_query, public_search_query, approval_status, check_interval_ms,
          next_check_at_ms, status, expires_at_ms, created_at_ms, updated_at_ms,
          last_evidence_at_ms, origin, guard_checked_forget_revision, first_poll_policy
        ) VALUES (?, ?, ?, '1', 1, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', 1800000, 100, 'resolved', ?, 100, 300, 100, 'explicit', 0, 'baseline_only')
      `).run(
        wId, CHAT_AMBIENT_GRANT_ID, `chat_msg:${m1.id}`,
        plan.kind, plan.title, JSON.stringify(plan.userContextAnchor), plan.entityKind, plan.entityId,
        plan.queryTemplate, plan.resolvedPublicQuery, plan.publicSearchQuery ?? null, 30 * dayMs,
      )
      v48.prepare('INSERT INTO watch_sources VALUES (?, ?, ?, ?, 1, 100)').run(CHAT_AMBIENT_GRANT_ID, `chat_msg:${m1.id}`, wId, '1')
      return { sessionId, wId, mPreUncitedId: mPreUncited.id }
    }

    const sMig = seedV48(migratedPath)
    const sRaw = seedV48(rawV48Path)

    // 1. Migrated v48 -> v49 DB
    {
      using db = openDatabase(migratedPath)
      expect(watchLifecycleBoundarySchemaAvailable(db)).toBe(true)
      expect(latestVersion).toBeGreaterThanOrEqual(watchLifecycleBoundaryVersion)
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: latestVersion })
      expect(db.prepare('SELECT resolved_boundary_ms FROM watch_items WHERE id = ?').get(sMig.wId)).toEqual({
        resolved_boundary_ms: 300,
      })
      const dream = commitChatRadarDream(db, snapshotFor(db, 400), {
        candidates: [{
          topicKey: 'topic:zig',
          title: 'zig 0.14',
          anchor: 'Pre-res uncited',
          entityKind: 'topic',
          entityId: 'zig 0.14 release',
          publicSearchQuery: 'zig 0.14 release',
          basis: 'explicit_tracking_request',
          evidenceMessageIds: [sMig.mPreUncitedId],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: true,
          watchPlan: makePlan('zig 0.14', 'zig 0.14 release'),
        }],
        memoryEdits: [],
        resolutions: [],
        now: 400,
        redact,
      })
      expect(dream.watchesCreated).toBe(0)
    }

    // 2. Raw unmigrated v48 DB (resolved_boundary_ms column absent)
    {
      using db = openDatabase(rawV48Path, memoryTiersVersion)
      expect(watchLifecycleBoundarySchemaAvailable(db)).toBe(false)
      const dream = commitChatRadarDream(db, snapshotFor(db, 400), {
        candidates: [{
          topicKey: 'topic:zig',
          title: 'zig 0.14',
          anchor: 'Pre-res uncited',
          entityKind: 'topic',
          entityId: 'zig 0.14 release',
          publicSearchQuery: 'zig 0.14 release',
          basis: 'explicit_tracking_request',
          evidenceMessageIds: [sRaw.mPreUncitedId],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: true,
          watchPlan: makePlan('zig 0.14', 'zig 0.14 release'),
        }],
        memoryEdits: [],
        resolutions: [],
        now: 400,
        redact,
      })
      expect(dream.watchesCreated).toBe(0)
    }
  })

  it('B1-6: P1-A same-batch resolve W1 + recreate W2 + repeated explicit mergeIntoCandidateId + Fast ordering + genuinely expired rejection', () => {
    using db = openDatabase(':memory:')
    const t1 = baseNow - 3 * dayMs
    const t2 = baseNow - hourMs
    const sessionId = initializePrimary(db, t1 - hourMs)

    const mOld = addHumanTurn(db, sessionId, 'Track rust v1.90', t1)
    const w1Plan = makePlan('rust 1.90', 'rust v1.90 release')
    commitChatFastWatches(db, { chatGrantGeneration: 1, forgetRevision: 0, decisionRevision: 0 }, {
      watches: [{
        topicKey: 'topic:rust',
        basis: 'explicit_tracking_request',
        plan: w1Plan,
        evidenceMessageIds: [mOld.id],
        lastEvidenceAtMs: t1,
        episodeKeys: [`${sessionId}:2026-12-15:0`],
      }],
      resolutions: [],
      now: t1 + 500,
    })
    const w1Id = ambientWatches(db, t1 + 500)[0]!.id
    // Make candidate 'active' (visible to Dream snapshot) and also insert a genuinely pre-expired candidate
    const candRow = db.prepare("SELECT id, updated_at_ms FROM chat_interest_candidates WHERE topic_key = 'topic:rust'")
      .get() as { id: string; updated_at_ms: number }
    const obsoleteHash = hashChatTopicKey('alias:obsolete-pre-res')
    db.prepare("UPDATE chat_interest_candidates SET status = 'active', merged_topic_hashes_json = ? WHERE id = ?")
      .run(JSON.stringify([obsoleteHash]), candRow.id)
    const genuinelyExpiredId = randomUUID()
    db.prepare(`
      INSERT INTO chat_interest_candidates (
        id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
        evidence_message_ids_json, episode_keys_json, merged_topic_hashes_json,
        first_evidence_at_ms, last_evidence_at_ms, expires_at_ms, guard_checked_forget_revision, status, updated_at_ms
      ) VALUES (?, 'topic:dead', 'dead', 'dead', 'topic', NULL, NULL, '[]', '[]', '[]', ?, ?, ?, 0, 'expired', ?)
    `).run(genuinelyExpiredId, t1, t1, t1 + 100, t1)

    db.prepare('UPDATE memory_review_watermarks SET radar_dreamed_through_seq = ? WHERE session_id = ?').run(mOld.seq, sessionId)

    const mRes = addHumanTurn(db, sessionId, 'Drop old rust 1.90 watch', t2 - 2000)
    const mA = addHumanTurn(db, sessionId, 'Actually track rust 1.91 part a', t2 - 1000)
    const mB = addHumanTurn(db, sessionId, 'And rust 1.91 part b', t2)

    const telemetry = createAttemptTelemetryBuffer()
    const snap = snapshotFor(db, t2 + 500)
    snap.visibleCandidateSnapshot.set(genuinelyExpiredId, { updatedAtMs: t1, topicKey: 'topic:dead', status: 'expired' })

    const dream = commitChatRadarDream(db, snap, {
      candidates: [
        {
          topicKey: 'alias:rust-part-a',
          mergeIntoCandidateId: candRow.id,
          expectedUpdatedAtMs: candRow.updated_at_ms,
          title: 'rust 1.91',
          anchor: 'Alias A',
          entityKind: 'topic',
          entityId: 'rust v1.90 release',
          publicSearchQuery: 'rust v1.90 release',
          basis: 'explicit_tracking_request',
          evidenceMessageIds: [mA.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: true,
          watchPlan: makePlan('rust 1.91', 'rust v1.90 release'),
        },
        {
          topicKey: 'alias:rust-part-b',
          mergeIntoCandidateId: candRow.id,
          expectedUpdatedAtMs: candRow.updated_at_ms,
          title: 'rust 1.91',
          anchor: 'Alias B',
          entityKind: 'topic',
          entityId: 'rust v1.90 release',
          publicSearchQuery: 'rust v1.90 release',
          basis: 'explicit_tracking_request',
          evidenceMessageIds: [mB.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: true,
          watchPlan: makePlan('rust 1.91', 'rust v1.90 release'),
        },
        {
          topicKey: 'alias:genuinely-expired',
          mergeIntoCandidateId: genuinelyExpiredId,
          expectedUpdatedAtMs: t1,
          title: 'dead',
          anchor: 'Should fail',
          entityKind: 'topic',
          entityId: null,
          publicSearchQuery: null,
          basis: 'explicit_tracking_request',
          evidenceMessageIds: [mB.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: false,
        },
      ],
      memoryEdits: [],
      resolutions: [{ watchId: w1Id, basis: 'explicit_resolution', evidenceMessageIds: [mRes.id] }],
      now: t2 + 500,
      redact,
    }, telemetry)

    expect(dream.watchesResolved).toBe(1)
    expect(dream.watchesCreated).toBe(1)
    expect(telemetry.drops.candidate_invalid_or_empty).toBe(1)

    const updatedCand = db.prepare('SELECT evidence_message_ids_json, merged_topic_hashes_json, status FROM chat_interest_candidates WHERE id = ?')
      .get(candRow.id) as { evidence_message_ids_json: string; merged_topic_hashes_json: string; status: string }
    expect(updatedCand.status).toBe('promoted_watch')
    expect(JSON.parse(updatedCand.evidence_message_ids_json)).toEqual([mA.id, mB.id])
    expect(JSON.parse(updatedCand.merged_topic_hashes_json)).toEqual([
      hashChatTopicKey('alias:rust-part-a'),
      hashChatTopicKey('alias:rust-part-b'),
    ])

    // Fast same-batch resolve W2 + create W3 without expiring W3's candidate
    const w2Id = ambientWatches(db, t2 + 500)[0]!.id
    const mC = addHumanTurn(db, sessionId, 'Switch to rust 1.92 now', t2 + 1000)
    const fast2 = commitChatFastWatches(db, {
      chatGrantGeneration: 1,
      forgetRevision: 0,
      decisionRevision: 0,
    }, {
      watches: [{
        topicKey: 'topic:rust',
        basis: 'explicit_tracking_request',
        plan: makePlan('rust 1.92', 'rust v1.90 release'),
        evidenceMessageIds: [mC.id],
        lastEvidenceAtMs: t2 + 1000,
        episodeKeys: [`${sessionId}:2026-12-18:0`],
      }],
      resolutions: [{ watchId: w2Id, basis: 'explicit_resolution', evidenceMessageIds: [mC.id] }],
      now: t2 + 1500,
    })
    expect(fast2.watchesResolved).toBe(1)
    expect(fast2.watchesCreated).toBe(1)
    const finalCand = db.prepare('SELECT status, evidence_message_ids_json FROM chat_interest_candidates WHERE id = ?')
      .get(candRow.id) as { status: string; evidence_message_ids_json: string }
    expect(finalCand.status).toBe('promoted_watch')
    expect(JSON.parse(finalCand.evidence_message_ids_json)).toEqual([mC.id])
  })

  it('B1-7: P1-B shared-source resolution (W1={a,shared}, W2={b,shared}), Fast pre-write ownership & same-batch eviction fallback', () => {
    using db = openDatabase(':memory:')
    const t1 = baseNow - 3 * dayMs
    const t2 = baseNow - 2 * dayMs
    const t3 = baseNow - hourMs
    const sessionId = initializePrimary(db, t1 - hourMs)

    const mA = addHumanTurn(db, sessionId, 'Topic alpha part A', t1)
    const mShared = addHumanTurn(db, sessionId, 'Shared discussion alpha and beta', t1 + 1000)
    const mB = addHumanTurn(db, sessionId, 'Topic beta part B', t1 + 2000)

    commitChatFastWatches(db, { chatGrantGeneration: 1, forgetRevision: 0, decisionRevision: 0 }, {
      watches: [
        {
          topicKey: 'topic:alpha',
          basis: 'explicit_tracking_request',
          plan: makePlan('alpha', 'alpha release'),
          evidenceMessageIds: [mA.id, mShared.id],
          lastEvidenceAtMs: t1 + 1000,
          episodeKeys: [`${sessionId}:2026-12-15:0`],
        },
        {
          topicKey: 'topic:beta',
          basis: 'explicit_tracking_request',
          plan: makePlan('beta', 'beta release'),
          evidenceMessageIds: [mB.id, mShared.id],
          lastEvidenceAtMs: t1 + 2000,
          episodeKeys: [`${sessionId}:2026-12-15:0`],
        },
      ],
      resolutions: [],
      now: t1 + 3000,
    })
    const watches = ambientWatches(db, t1 + 3000)
    const w1 = watches.find((w) => w.publicSearchQuery === 'alpha release')!
    const w2 = watches.find((w) => w.publicSearchQuery === 'beta release')!

    const mRes1 = addHumanTurn(db, sessionId, 'Resolve alpha', t2)
    commitChatFastWatches(db, { chatGrantGeneration: 1, forgetRevision: 0, decisionRevision: 0 }, {
      watches: [],
      resolutions: [{ watchId: w1.id, basis: 'explicit_resolution', evidenceMessageIds: [mRes1.id] }],
      now: t2 + 500,
    })
    expect(db.prepare("SELECT status FROM chat_interest_candidates WHERE topic_key = 'topic:alpha'").get()).toEqual({ status: 'expired' })
    expect(db.prepare("SELECT status FROM chat_interest_candidates WHERE topic_key = 'topic:beta'").get()).toEqual({ status: 'promoted_watch' })

    // Fast pre-write ownership: topic:alpha (if forced promoted_watch) does NOT own w2, so Fast creates new watch without carrying mA
    db.prepare("UPDATE chat_interest_candidates SET status = 'promoted_watch' WHERE topic_key = 'topic:alpha'").run()
    const mA2 = addHumanTurn(db, sessionId, 'Re-track alpha fresh', t2 + 2000)
    commitChatFastWatches(db, { chatGrantGeneration: 1, forgetRevision: 0, decisionRevision: 0 }, {
      watches: [{
        topicKey: 'topic:alpha',
        basis: 'explicit_tracking_request',
        plan: makePlan('alpha', 'alpha release'),
        evidenceMessageIds: [mA2.id],
        lastEvidenceAtMs: t2 + 2000,
        episodeKeys: [`${sessionId}:2026-12-16:0`],
      }],
      resolutions: [],
      now: t2 + 2500,
    })
    const alphaCand = db.prepare("SELECT evidence_message_ids_json FROM chat_interest_candidates WHERE topic_key = 'topic:alpha'")
      .get() as { evidence_message_ids_json: string }
    expect(JSON.parse(alphaCand.evidence_message_ids_json)).toEqual([mA2.id])

    // Same-batch eviction of owned inferred watches with overlapping [old, new] evidence:
    // (a) gamma (independent_recurring_interest) MUST NOT recreate watch and drops mInf
    // (b) delta (explicit_tracking_request) recreates watch with ONLY [mExpFresh] (NOT mExpOld!)
    const mInf = addHumanTurn(db, sessionId, 'Inferred topic gamma', t3 - 10_000)
    const mExpOld = addHumanTurn(db, sessionId, 'Inferred topic delta old', t3 - 8_000)
    commitChatFastWatches(db, { chatGrantGeneration: 1, forgetRevision: 0, decisionRevision: 0 }, {
      watches: [
        {
          topicKey: 'topic:gamma',
          basis: 'fast_unresolved_issue',
          plan: makePlan('gamma', 'gamma release'),
          evidenceMessageIds: [mInf.id],
          lastEvidenceAtMs: t3 - 10_000,
          episodeKeys: [`${sessionId}:2026-12-18:0`],
        },
        {
          topicKey: 'topic:delta',
          basis: 'fast_unresolved_issue',
          plan: makePlan('delta', 'delta release'),
          evidenceMessageIds: [mExpOld.id],
          lastEvidenceAtMs: t3 - 8_000,
          episodeKeys: [`${sessionId}:2026-12-18:0`],
        },
      ],
      resolutions: [],
      now: t3 - 7000,
    })
    const gammaWatch = ambientWatches(db, t3 - 7000).find((w) => w.publicSearchQuery === 'gamma release')!
    const deltaWatch = ambientWatches(db, t3 - 7000).find((w) => w.publicSearchQuery === 'delta release')!
    db.prepare('UPDATE memory_review_watermarks SET radar_dreamed_through_seq = ? WHERE session_id = ?').run(mExpOld.seq, sessionId)

    // Add 3 more inferred watches so activeChatInferredCount = 5 and gammaWatch + deltaWatch (2 oldest) get evicted by winner1 + winner2!
    for (let i = 0; i < 3; i++) {
      const mFill = addHumanTurn(db, sessionId, `Filler ${i}`, t3 - 5000 + i * 100)
      commitChatFastWatches(db, { chatGrantGeneration: 1, forgetRevision: 0, decisionRevision: 0 }, {
        watches: [{
          topicKey: `topic:filler-${i}`,
          basis: 'fast_unresolved_issue',
          plan: makePlan(`filler ${i}`, `filler-${i} query`),
          evidenceMessageIds: [mFill.id],
          lastEvidenceAtMs: t3 - 5000 + i * 100,
          episodeKeys: [`${sessionId}:2026-12-18:0`],
        }],
        resolutions: [],
        now: t3 - 4000 + i * 100,
        maxNewInferredWatches: 5,
      })
    }
    expect(w2.id).toBeTruthy()
    expect(ambientWatches(db, t3 + 1000).some((w) => w.id === gammaWatch.id)).toBe(true)
    expect(ambientWatches(db, t3 + 1000).some((w) => w.id === deltaWatch.id)).toBe(true)

    const mNewWin1 = addHumanTurn(db, sessionId, 'New inferred winner 1', t3 + 500)
    const mNewWin2 = addHumanTurn(db, sessionId, 'New inferred winner 2', t3 + 600)
    const mGammaFresh = addHumanTurn(db, sessionId, 'Gamma fresh casual mention', t3 + 700)
    const mExpFresh = addHumanTurn(db, sessionId, 'Explicitly re-track delta release', t3 + 800)
    const snap2 = snapshotFor(db, t3 + 2000)
    // Add mInf and mExpOld into snap2 groups so overlapping [old, new] evidence passes snapshot membership check!
    snap2.groups[0]!.messages.unshift(
      { id: mInf.id, seq: mInf.seq, date: '2026-12-18', createdAtMs: mInf.createdAtMs, episodeKey: `${sessionId}:2026-12-18:0`, human: mInf.text, precedingAssistant: '', replyAssistant: '' },
      { id: mExpOld.id, seq: mExpOld.seq, date: '2026-12-18', createdAtMs: mExpOld.createdAtMs, episodeKey: `${sessionId}:2026-12-18:0`, human: mExpOld.text, precedingAssistant: '', replyAssistant: '' },
    )
    const dreamEvict = commitChatRadarDream(db, snap2, {
      candidates: [
        {
          topicKey: 'topic:winner-1',
          title: 'winner 1',
          anchor: 'Evicts gamma',
          entityKind: 'topic',
          entityId: 'winner-1 query',
          publicSearchQuery: 'winner-1 query',
          basis: 'fast_unresolved_issue',
          evidenceMessageIds: [mNewWin1.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: true,
          watchPlan: makePlan('winner 1', 'winner-1 query'),
        },
        {
          topicKey: 'topic:winner-2',
          title: 'winner 2',
          anchor: 'Evicts delta',
          entityKind: 'topic',
          entityId: 'winner-2 query',
          publicSearchQuery: 'winner-2 query',
          basis: 'fast_unresolved_issue',
          evidenceMessageIds: [mNewWin2.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: true,
          watchPlan: makePlan('winner 2', 'winner-2 query'),
        },
        {
          topicKey: 'topic:gamma',
          title: 'gamma',
          anchor: 'Gamma overlapping old+new',
          entityKind: 'topic',
          entityId: 'gamma release',
          publicSearchQuery: 'gamma release',
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [mInf.id, mGammaFresh.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: true,
          watchPlan: makePlan('gamma', 'gamma release'),
        },
        {
          topicKey: 'topic:delta',
          title: 'delta',
          anchor: 'Delta explicit overlapping old+new',
          entityKind: 'topic',
          entityId: 'delta release',
          publicSearchQuery: 'delta release',
          basis: 'explicit_tracking_request',
          evidenceMessageIds: [mExpOld.id, mExpFresh.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: true,
          watchPlan: makePlan('delta', 'delta release'),
        },
      ],
      memoryEdits: [],
      resolutions: [],
      now: t3 + 2000,
      redact,
    })
    expect(dreamEvict.watchesCreated).toBe(3) // winner-1, winner-2, and explicit delta recreated; gamma NOT recreated!
    const gammaCandAfter = db.prepare("SELECT status, evidence_message_ids_json FROM chat_interest_candidates WHERE topic_key = 'topic:gamma'")
      .get() as { status: string; evidence_message_ids_json: string }
    expect(gammaCandAfter.status).toBe('active')
    expect(JSON.parse(gammaCandAfter.evidence_message_ids_json)).toEqual([mGammaFresh.id])
    const deltaWatchAfter = ambientWatches(db, t3 + 2000).find((w) => w.publicSearchQuery === 'delta release')!
    expect(deltaWatchAfter).toBeDefined()
    expect(deltaWatchAfter.id).not.toBe(deltaWatch.id)
    expect(watchSourceMsgIds(db, deltaWatchAfter.id)).toEqual([mExpFresh.id])
    const deltaCandAfter = db.prepare("SELECT status, evidence_message_ids_json FROM chat_interest_candidates WHERE topic_key = 'topic:delta'")
      .get() as { status: string; evidence_message_ids_json: string }
    expect(deltaCandAfter.status).toBe('promoted_watch')
    expect(JSON.parse(deltaCandAfter.evidence_message_ids_json)).toEqual([mExpFresh.id])

    // Alias-key eviction probe: candidate with a DIFFERENT topic_key (no ownedActiveWatchId) targeting evicted watch via overlapping [old, fresh]
    // AND subsequent same-batch recurring sibling without mergeIntoWatchId across 2 distinct episodes (t2 vs t3)!
    {
      using aliasDb = openDatabase(':memory:')
      const sAlias = initializePrimary(aliasDb, t1 - hourMs)
      const mOldA = addHumanTurn(aliasDb, sAlias, 'Alias gamma old', t2)
      const mOldB = addHumanTurn(aliasDb, sAlias, 'Alias delta old', t2 + 1000)
      commitChatFastWatches(aliasDb, { chatGrantGeneration: 1, forgetRevision: 0, decisionRevision: 0 }, {
        watches: [
          { topicKey: 'topic:ga', basis: 'fast_unresolved_issue', plan: makePlan('gamma alias target', 'ga release'), evidenceMessageIds: [mOldA.id], lastEvidenceAtMs: t2, episodeKeys: [`${sAlias}:2026-12-16:0`] },
          { topicKey: 'topic:da', basis: 'fast_unresolved_issue', plan: makePlan('delta alias target', 'da release'), evidenceMessageIds: [mOldB.id], lastEvidenceAtMs: t2 + 1000, episodeKeys: [`${sAlias}:2026-12-16:0`] },
        ],
        resolutions: [],
        now: t2 + 2000,
      })
      const gaWatch = ambientWatches(aliasDb, t2 + 2000).find((w) => w.publicSearchQuery === 'ga release')!
      const daWatch = ambientWatches(aliasDb, t2 + 2000).find((w) => w.publicSearchQuery === 'da release')!
      for (let i = 0; i < 3; i++) {
        const mf = addHumanTurn(aliasDb, sAlias, `Alias filler ${i}`, t3 - 5000 + i * 100)
        commitChatFastWatches(aliasDb, { chatGrantGeneration: 1, forgetRevision: 0, decisionRevision: 0 }, {
          watches: [{ topicKey: `topic:af-${i}`, basis: 'fast_unresolved_issue', plan: makePlan(`af ${i}`, `af-${i} query`), evidenceMessageIds: [mf.id], lastEvidenceAtMs: t3 - 5000 + i * 100, episodeKeys: [`${sAlias}:2026-12-18:0`] }],
          resolutions: [],
          now: t3 - 4000 + i * 100,
          maxNewInferredWatches: 5,
        })
      }
      const mWinA = addHumanTurn(aliasDb, sAlias, 'Alias winner A', t3 + 500)
      const mWinB = addHumanTurn(aliasDb, sAlias, 'Alias winner B', t3 + 600)
      const mFreshA = addHumanTurn(aliasDb, sAlias, 'Alias gamma fresh', t3 + 700)
      const mFreshB = addHumanTurn(aliasDb, sAlias, 'Alias delta explicit fresh', t3 + 800)
      const resAlias = commitChatRadarDream(aliasDb, snapshotFor(aliasDb, t3 + 2000), {
        candidates: [
          { topicKey: 'topic:win-a', title: 'win a', anchor: 'Win A', entityKind: 'topic', entityId: 'win-a', publicSearchQuery: 'win-a query', basis: 'fast_unresolved_issue', evidenceMessageIds: [mWinA.id], shouldSaveInterestMemory: false, shouldTrackPublicWatch: true, watchPlan: makePlan('win a', 'win-a query') },
          { topicKey: 'topic:win-b', title: 'win b', anchor: 'Win B', entityKind: 'topic', entityId: 'win-b', publicSearchQuery: 'win-b query', basis: 'fast_unresolved_issue', evidenceMessageIds: [mWinB.id], shouldSaveInterestMemory: false, shouldTrackPublicWatch: true, watchPlan: makePlan('win b', 'win-b query') },
          {
            opId: 'ga-alias-old',
            topicKey: 'topic:ga-different-key',
            title: 'gamma alias target',
            anchor: 'Alias recurring old',
            entityKind: 'topic',
            entityId: 'ga release',
            publicSearchQuery: 'ga release',
            basis: 'independent_recurring_interest',
            evidenceMessageIds: [mOldA.id],
            shouldSaveInterestMemory: false,
            shouldTrackPublicWatch: true,
            watchPlan: makePlan('gamma alias target', 'ga release', { mergeIntoWatchId: gaWatch.id }),
          },
          {
            opId: 'ga-alias-fresh-sibling',
            topicKey: 'topic:ga-different-key',
            title: 'Renamed Ga Fresh Sibling',
            anchor: 'Fresh recurring sibling without merge target',
            entityKind: 'topic',
            entityId: 'renamed_ga_fresh',
            publicSearchQuery: 'renamed ga fresh query',
            basis: 'independent_recurring_interest',
            evidenceMessageIds: [mFreshA.id],
            shouldSaveInterestMemory: false,
            shouldTrackPublicWatch: true,
            watchPlan: makePlan('Renamed Ga Fresh Sibling', 'renamed ga fresh query'),
          },
          {
            topicKey: 'topic:da-different-key',
            title: 'delta alias target',
            anchor: 'Alias explicit overlap',
            entityKind: 'topic',
            entityId: 'da release',
            publicSearchQuery: 'da release',
            basis: 'explicit_tracking_request',
            evidenceMessageIds: [mOldB.id, mFreshB.id],
            shouldSaveInterestMemory: false,
            shouldTrackPublicWatch: true,
            watchPlan: makePlan('delta alias target', 'da release', { mergeIntoWatchId: daWatch.id }),
          },
        ],
        memoryEdits: [],
        resolutions: [],
        now: t3 + 2000,
        redact,
      })
      expect(resAlias.watchesCreated).toBe(3) // win-a, win-b, and explicit da-different-key recreated; ga-different-key NOT created!
      const gaCand = aliasDb.prepare("SELECT status, evidence_message_ids_json FROM chat_interest_candidates WHERE topic_key = 'topic:ga-different-key'")
        .get() as { status: string; evidence_message_ids_json: string }
      expect(gaCand.status).toBe('active')
      expect(JSON.parse(gaCand.evidence_message_ids_json)).toEqual([mFreshA.id])
      const daWatchAfter = ambientWatches(aliasDb, t3 + 2000).find((w) => w.publicSearchQuery === 'da release')!
      expect(daWatchAfter.id).not.toBe(daWatch.id)
      expect(watchSourceMsgIds(aliasDb, daWatchAfter.id)).toEqual([mFreshB.id])
    }
  })

  it('B1-8: P1-C Dream Fast-create -> Resolve -> Overlapping Dream corpus [m1, m2] blocks watch while preserving ongoing_fact memory', () => {
    using db = openDatabase(':memory:')
    const t1 = baseNow - 2 * dayMs
    const tRes = baseNow - dayMs
    const t2 = baseNow - hourMs
    const sessionId = initializePrimary(db, t1 - hourMs)

    const m1 = addHumanTurn(db, sessionId, 'Track vitest v4 release and I am migrating tests to vitest v4', t1)
    commitChatFastWatches(db, { chatGrantGeneration: 1, forgetRevision: 0, decisionRevision: 0 }, {
      watches: [{
        topicKey: 'topic:vitest',
        basis: 'explicit_tracking_request',
        plan: makePlan('vitest v4', 'vitest v4 release'),
        evidenceMessageIds: [m1.id],
        lastEvidenceAtMs: t1,
        episodeKeys: [`${sessionId}:2026-12-16:0`],
      }],
      resolutions: [],
      now: t1 + 500,
    })
    const w1Id = ambientWatches(db, t1 + 500)[0]!.id

    const mRes = addHumanTurn(db, sessionId, 'Stop tracking vitest v4', tRes)
    commitChatFastWatches(db, { chatGrantGeneration: 1, forgetRevision: 0, decisionRevision: 0 }, {
      watches: [],
      resolutions: [{ watchId: w1Id, basis: 'explicit_resolution', evidenceMessageIds: [mRes.id] }],
      now: tRes + 500,
    })

    // Dream watermark is still at 0 so Dream sees overlapping [m1, m2]!
    const m2 = addHumanTurn(db, sessionId, 'Still migrating our monorepo tests to vitest v4', t2)
    const dream = commitChatRadarDream(db, snapshotFor(db, t2 + 500), {
      candidates: [{
        topicKey: 'topic:vitest',
        title: 'vitest v4',
        anchor: 'Migrating tests to vitest v4',
        entityKind: 'topic',
        entityId: 'vitest v4 release',
        publicSearchQuery: 'vitest v4 release',
        basis: 'independent_recurring_interest',
        evidenceMessageIds: [m1.id, m2.id],
        shouldSaveInterestMemory: true,
        shouldTrackPublicWatch: true,
        watchPlan: makePlan('vitest v4', 'vitest v4 release'),
        memoryEdit: {
          op: 'add',
          bucket: 'memory',
          category: 'ongoing_fact',
          content: 'Migrating monorepo tests to vitest v4',
          sourceMessageIds: [m1.id, m2.id],
        },
      }],
      memoryEdits: [],
      resolutions: [],
      now: t2 + 500,
      redact,
    })
    expect(dream.watchesCreated).toBe(0)
    expect(dream.memoriesApplied).toBe(1)
    const mem = readMemory(db).items.find((i) => i.content.includes('vitest v4'))
    expect(mem).toBeDefined()
    const sources = (db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ? ORDER BY message_id ASC')
      .all(mem!.id) as Array<{ message_id: string }>).map((r) => r.message_id)
    expect(sources).toEqual([m1.id, m2.id].sort())
  })

  it('B1-9: P1-C chronology, older-citation guard, exact same-batch boundary exception & external resolveAmbientWatch', () => {
    using db = openDatabase(':memory:')
    const t1 = baseNow - 3 * dayMs
    const tPreUncited = baseNow - 2 * dayMs - 5000
    const tRes = baseNow - 2 * dayMs
    const sessionId = initializePrimary(db, t1 - hourMs)

    const m1 = addHumanTurn(db, sessionId, 'Track node 24', t1)
    const mPre = addHumanTurn(db, sessionId, 'Track node 24 please (pre-resolution uncited)', tPreUncited)
    const mOlder = addHumanTurn(db, sessionId, 'Older non-watch-source message on node 24', tPreUncited + 1000)
    const mRes = addHumanTurn(db, sessionId, 'Drop node 24, actually track node 24 again in same msg', tRes)
    db.prepare('UPDATE memory_review_watermarks SET radar_dreamed_through_seq = ? WHERE session_id = ?').run(m1.seq, sessionId)

    commitChatFastWatches(db, { chatGrantGeneration: 1, forgetRevision: 0, decisionRevision: 0 }, {
      watches: [{
        topicKey: 'topic:node24',
        basis: 'explicit_tracking_request',
        plan: makePlan('node 24', 'node 24 release'),
        evidenceMessageIds: [m1.id],
        lastEvidenceAtMs: t1,
        episodeKeys: [`${sessionId}:2026-12-15:0`],
      }],
      resolutions: [],
      now: t1 + 500,
    })
    const w1Id = ambientWatches(db, t1 + 500)[0]!.id

    // Exact same-batch boundary message (created_at_ms === resolvedBoundaryMs) explicit resolve + re-track IS permitted,
    // whereas un-dreamed non-watch-source mOlder (created_at_ms < resolvedBoundaryMs) in res.evidenceMessageIds is excluded!
    const sameBatch = commitChatRadarDream(db, snapshotFor(db, tRes + 1000), {
      candidates: [{
        topicKey: 'topic:node24',
        title: 'node 24',
        anchor: 'Same-msg retrack',
        entityKind: 'topic',
        entityId: 'node 24 release',
        publicSearchQuery: 'node 24 release',
        basis: 'explicit_tracking_request',
        evidenceMessageIds: [mOlder.id, mRes.id],
        shouldSaveInterestMemory: false,
        shouldTrackPublicWatch: true,
        watchPlan: makePlan('node 24', 'node 24 release'),
      }],
      memoryEdits: [],
      resolutions: [{ watchId: w1Id, basis: 'explicit_resolution', evidenceMessageIds: [mOlder.id, mRes.id] }],
      now: tRes + 1000,
      redact,
    })
    expect(sameBatch.watchesResolved).toBe(1)
    expect(sameBatch.watchesCreated).toBe(1)
    const w2Id = ambientWatches(db, tRes + 1000)[0]!.id
    expect(watchSourceMsgIds(db, w2Id)).toEqual([mRes.id]) // m1 excluded!

    // External UI resolveAmbientWatch()
    expect(resolveAmbientWatch(db, w2Id, tRes + 5000)).toBe(true)

    // Pre-resolution uncited explicit request in a non-empty un-dreamed session MUST be rejected in both Dream & Fast
    const session2 = initializePrimary(db, t1 - hourMs)
    const mPre2 = addHumanTurn(db, session2, 'Track node 24 please (pre-resolution uncited in s2)', tPreUncited)
    const snapPre = snapshotFor(db, tRes + 6000)
    expect(snapPre.groups.some((g) => g.messages.some((m) => m.id === mPre2.id))).toBe(true)
    const dreamPre = commitChatRadarDream(db, snapPre, {
      candidates: [{
        topicKey: 'topic:node24',
        title: 'node 24',
        anchor: 'Pre-res uncited',
        entityKind: 'topic',
        entityId: 'node 24 release',
        publicSearchQuery: 'node 24 release',
        basis: 'explicit_tracking_request',
        evidenceMessageIds: [mPre2.id],
        shouldSaveInterestMemory: false,
        shouldTrackPublicWatch: true,
        watchPlan: makePlan('node 24', 'node 24 release'),
      }],
      memoryEdits: [],
      resolutions: [],
      now: tRes + 6000,
      redact,
    })
    expect(dreamPre.status).toBe('committed')
    expect(dreamPre.watchesCreated).toBe(0)

    const fastPre = commitChatFastWatches(db, {
      chatGrantGeneration: 1,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
    }, {
      watches: [{
        topicKey: 'topic:node24',
        basis: 'explicit_tracking_request',
        plan: makePlan('node 24', 'node 24 release'),
        evidenceMessageIds: [mPre.id],
        lastEvidenceAtMs: tPreUncited,
        episodeKeys: [`${sessionId}:2026-12-16:0`],
      }],
      resolutions: [],
      now: tRes + 7000,
    })
    expect(fastPre.watchesCreated).toBe(0)
  })

  it('B1-10: naturally expired/dismissed watch + commitChatFastWatches lifecycle parity resets dead-watch candidate cleanly', () => {
    using db = openDatabase(':memory:')
    const t1 = baseNow - 40 * dayMs
    const t2 = baseNow - hourMs
    const sessionId = initializePrimary(db, t1 - hourMs)

    const m1 = addHumanTurn(db, sessionId, 'Track old watch topic', t1)
    commitChatFastWatches(db, { chatGrantGeneration: 1, forgetRevision: 0, decisionRevision: 0 }, {
      watches: [{
        topicKey: 'topic:expired-watch',
        basis: 'explicit_tracking_request',
        plan: makePlan('expired watch', 'expired watch query'),
        evidenceMessageIds: [m1.id],
        lastEvidenceAtMs: t1,
        episodeKeys: [`${sessionId}:2026-11-08:0`],
      }],
      resolutions: [],
      now: t1 + 500,
    })
    const w1Id = ambientWatches(db, t1 + 500)[0]!.id
    // Watch naturally expired at t1 + 30d (< baseNow) while candidate row artificially still had future expires_at_ms
    db.prepare('UPDATE chat_interest_candidates SET expires_at_ms = ? WHERE topic_key = ?').run(baseNow + dayMs, 'topic:expired-watch')
    expect(ambientWatches(db, t2)).toHaveLength(0)

    const m2 = addHumanTurn(db, sessionId, 'Track expired watch topic again', t2)
    const fast = commitChatFastWatches(db, { chatGrantGeneration: 1, forgetRevision: 0, decisionRevision: 0 }, {
      watches: [{
        topicKey: 'topic:expired-watch',
        basis: 'explicit_tracking_request',
        plan: makePlan('expired watch', 'expired watch query'),
        evidenceMessageIds: [m2.id],
        lastEvidenceAtMs: t2,
        episodeKeys: [`${sessionId}:2026-12-18:0`],
      }],
      resolutions: [],
      now: t2 + 500,
    })
    expect(fast.watchesCreated).toBe(1)
    const w2Id = ambientWatches(db, t2 + 500)[0]!.id
    expect(w2Id).not.toBe(w1Id)
    const cand = db.prepare("SELECT status, evidence_message_ids_json FROM chat_interest_candidates WHERE topic_key = 'topic:expired-watch'")
      .get() as { status: string; evidence_message_ids_json: string }
    expect(cand.status).toBe('promoted_watch')
    expect(JSON.parse(cand.evidence_message_ids_json)).toEqual([m2.id])

    // Evicted/dismissed watch sets resolved_boundary_ms = max(last_evidence_at_ms, created_at_ms) so pre-evict fails & m3 passes
    expect(evictOldestInferredChatWatch(db, t2 + 1000)).toBe(false) // explicit not evicted
    db.prepare("UPDATE watch_items SET origin = 'chat_fast' WHERE id = ?").run(w2Id)
    expect(evictOldestInferredChatWatch(db, t2 + 1000)).toBe(true)
    const evictedRow = db.prepare('SELECT status, resolved_boundary_ms FROM watch_items WHERE id = ?').get(w2Id) as {
      status: string; resolved_boundary_ms: number
    }
    expect(evictedRow.status).toBe('dismissed')
    expect(evictedRow.resolved_boundary_ms).toBe(t2 + 500)

    const mPreEvict = addHumanTurn(db, sessionId, 'Before eviction boundary', t2 + 400)
    const fastPreEvict = commitChatFastWatches(db, {
      chatGrantGeneration: 1,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
    }, {
      watches: [{
        topicKey: 'topic:expired-watch',
        basis: 'explicit_tracking_request',
        plan: makePlan('expired watch', 'expired watch query'),
        evidenceMessageIds: [mPreEvict.id],
        lastEvidenceAtMs: t2 + 400,
        episodeKeys: [`${sessionId}:2026-12-18:0`],
      }],
      resolutions: [],
      now: t2 + 1500,
    })
    expect(fastPreEvict.watchesCreated).toBe(0)

    const m3 = addHumanTurn(db, sessionId, 'Explicitly track expired watch topic after eviction', t2 + 2000)
    const fast3 = commitChatFastWatches(db, {
      chatGrantGeneration: 1,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
    }, {
      watches: [{
        topicKey: 'topic:expired-watch',
        basis: 'explicit_tracking_request',
        plan: makePlan('expired watch', 'expired watch query'),
        evidenceMessageIds: [m3.id],
        lastEvidenceAtMs: t2 + 2000,
        episodeKeys: [`${sessionId}:2026-12-18:0`],
      }],
      resolutions: [],
      now: t2 + 2500,
    })
    expect(fast3.watchesCreated).toBe(1)
    const w3Id = ambientWatches(db, t2 + 2500)[0]!.id
    expect(w3Id).not.toBe(w2Id)
    expect(watchSourceMsgIds(db, w3Id)).toEqual([m3.id])
  })
})

describe('B2 Core Budget Exceeded & Observation Coordination Regressions (10 cases)', () => {
  it('B2-1: Core memory budget exceeded (no prior linked obs) creates deferred chat_radar obs, binds link, sets pressure relief & advances watermark', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 2 * dayMs)
    fillCoreMemoryToCapacity(db, 0.98)

    const m1 = addHumanTurn(db, sessionId, 'Migrating search index to Tantivy', baseNow - dayMs)
    const m2 = addHumanTurn(db, sessionId, 'Finishing Tantivy search index schema', baseNow - hourMs)
    const res = commitChatRadarDream(db, snapshotFor(db, baseNow), {
      candidates: [{
        topicKey: 'topic:tantivy',
        title: 'Tantivy',
        anchor: 'Migrating search index to Tantivy',
        entityKind: 'topic',
        entityId: 'tantivy',
        publicSearchQuery: null,
        basis: 'independent_recurring_interest',
        evidenceMessageIds: [m1.id, m2.id],
        shouldSaveInterestMemory: true,
        shouldTrackPublicWatch: false,
        memoryEdit: {
          op: 'add',
          bucket: 'memory',
          category: 'ongoing_fact',
          content: 'Migrating search index to Tantivy in production ' + 'z'.repeat(160),
          sourceMessageIds: [m1.id, m2.id],
        },
      }],
      memoryEdits: [],
      resolutions: [],
      now: baseNow,
      redact,
    })

    expect(res.status).toBe('committed')
    expect(res.memoriesApplied).toBe(0)
    expect(res.observationsProposed).toBe(1)
    expect(isMemoryPressureReliefNeeded(db)).toBe(true)

    const obs = db.prepare("SELECT id, origin, scope_note, status FROM memory_observations WHERE origin = 'chat_radar'")
      .get() as { id: string; origin: string; scope_note: string; status: string }
    expect(obs.scope_note).toBe('deferred:budget_exceeded')
    expect(obs.status).toBe('provisional')
    expect(db.prepare("SELECT linked_observation_id FROM chat_interest_candidates WHERE topic_key = 'topic:tantivy'").get())
      .toEqual({ linked_observation_id: obs.id })
    expect(db.prepare('SELECT radar_dreamed_through_seq FROM memory_review_watermarks WHERE session_id = ?').get(sessionId))
      .toEqual({ radar_dreamed_through_seq: m2.seq })
  })

  it('B2-2: Core memory budget exceeded WITH live priorLinkedObservationId & meaningful scope updates in-place preserving deferred | <meaningful>', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 3 * dayMs)
    const m1 = addHumanTurn(db, sessionId, 'Testing ClickHouse cluster', baseNow - 2 * dayMs)

    // Create initial candidate + pending observation with meaningful scopeNote
    const r1 = commitChatRadarDream(db, snapshotFor(db, baseNow - dayMs), {
      candidates: [{
        topicKey: 'topic:clickhouse',
        title: 'ClickHouse',
        anchor: 'Telemetry cluster',
        entityKind: 'topic',
        entityId: null,
        publicSearchQuery: null,
        basis: 'independent_recurring_interest',
        evidenceMessageIds: [m1.id],
        shouldSaveInterestMemory: true,
        shouldTrackPublicWatch: false,
        pendingObservation: {
          kind: 'ongoing_fact',
          bucket: 'memory',
          draftFact: 'Testing ClickHouse telemetry cluster',
          scopeNote: 'Backend telemetry project',
        },
      }],
      memoryEdits: [],
      resolutions: [],
      now: baseNow - dayMs,
      redact,
    })
    expect(r1.observationsProposed).toBe(1)
    const priorObsRow = db.prepare("SELECT id, draft_fact, scope_note, updated_at_ms FROM memory_observations WHERE origin = 'chat_radar'")
      .get() as { id: string; draft_fact: string; scope_note: string | null; updated_at_ms: number }
    const priorObsId = priorObsRow.id

    fillCoreMemoryToCapacity(db, 0.98)
    const m2 = addHumanTurn(db, sessionId, 'Moving telemetry to ClickHouse', baseNow - hourMs)
    const r2 = commitChatRadarDream(db, snapshotFor(db, baseNow), {
      candidates: [{
        topicKey: 'topic:clickhouse',
        title: 'ClickHouse',
        anchor: 'Moving telemetry to ClickHouse',
        entityKind: 'topic',
        entityId: null,
        publicSearchQuery: null,
        basis: 'independent_recurring_interest',
        evidenceMessageIds: [m2.id],
        shouldSaveInterestMemory: true,
        shouldTrackPublicWatch: false,
        expectedLinkedObservation: {
          id: priorObsRow.id,
          draftFact: priorObsRow.draft_fact,
          scopeNote: priorObsRow.scope_note,
          updatedAtMs: priorObsRow.updated_at_ms,
        },
        memoryEdit: {
          op: 'add',
          bucket: 'memory',
          category: 'ongoing_fact',
          content: 'Migrating backend telemetry storage to ClickHouse cluster ' + 'q'.repeat(160),
          sourceMessageIds: [m1.id, m2.id],
        },
      }],
      memoryEdits: [],
      resolutions: [],
      now: baseNow,
      redact,
    })
    expect(r2.status).toBe('committed')
    const allObs = db.prepare("SELECT id, scope_note, draft_fact FROM memory_observations WHERE origin = 'chat_radar'")
      .all() as Array<{ id: string; scope_note: string; draft_fact: string }>
    expect(allObs).toHaveLength(1)
    expect(allObs[0]!.id).toBe(priorObsId)
    expect(allObs[0]!.scope_note).toBe('deferred:budget_exceeded | Backend telemetry project')
    expect(allObs[0]!.draft_fact).toContain('Migrating backend telemetry storage to ClickHouse cluster')
  })

  it('B2-3: P1-4 [pending, budget_exceeded] and [budget_exceeded, pending] deterministically yield ONE authoritative obs with ZERO orphans', () => {
    for (const order of ['pending_first', 'budget_first'] as const) {
      using db = openDatabase(':memory:')
      const sessionId = initializePrimary(db, baseNow - 2 * dayMs)
      fillCoreMemoryToCapacity(db, 0.98)
      const m1 = addHumanTurn(db, sessionId, 'Note 1 on Meilisearch', baseNow - dayMs)
      const m2 = addHumanTurn(db, sessionId, 'Note 2 on Meilisearch', baseNow - hourMs)

      const pendingCand = {
        opId: 'op-pend',
        topicKey: 'topic:meili',
        title: 'Meilisearch',
        anchor: 'Pending note',
        entityKind: 'topic',
        entityId: null,
        publicSearchQuery: null,
        basis: 'independent_recurring_interest' as const,
        evidenceMessageIds: [m1.id],
        shouldSaveInterestMemory: true,
        shouldTrackPublicWatch: false,
        pendingObservation: {
          kind: 'ongoing_fact' as const,
          bucket: 'memory' as const,
          draftFact: 'Considering Meilisearch',
          scopeNote: 'Docs search engine',
        },
      }
      const budgetCand = {
        opId: 'op-budg',
        topicKey: 'topic:meili',
        title: 'Meilisearch',
        anchor: 'Committed note',
        entityKind: 'topic',
        entityId: null,
        publicSearchQuery: null,
        basis: 'independent_recurring_interest' as const,
        evidenceMessageIds: [m2.id],
        shouldSaveInterestMemory: true,
        shouldTrackPublicWatch: false,
        memoryEdit: {
          op: 'add' as const,
          bucket: 'memory' as const,
          category: 'ongoing_fact' as const,
          content: 'Migrating docs search engine to Meilisearch ' + 'm'.repeat(160),
          sourceMessageIds: [m1.id, m2.id],
        },
      }

      const candidates = order === 'pending_first' ? [pendingCand, budgetCand] : [budgetCand, pendingCand]
      commitChatRadarDream(db, snapshotFor(db, baseNow), {
        candidates,
        memoryEdits: [],
        resolutions: [],
        now: baseNow,
        redact,
      })

      const rows = db.prepare("SELECT id, draft_fact, scope_note, source_message_ids_json FROM memory_observations WHERE origin = 'chat_radar'")
        .all() as Array<{ id: string; draft_fact: string; scope_note: string; source_message_ids_json: string }>
      expect(rows).toHaveLength(1)
      expect(rows[0]!.scope_note).toBe('deferred:budget_exceeded | Docs search engine')
      expect(rows[0]!.draft_fact).toContain('Migrating docs search engine to Meilisearch')
      expect(JSON.parse(rows[0]!.source_message_ids_json)).toEqual([m1.id, m2.id])
      expect(db.prepare("SELECT linked_observation_id FROM chat_interest_candidates WHERE topic_key = 'topic:meili'").get())
        .toEqual({ linked_observation_id: rows[0]!.id })
    }

    // Test BOTH permutations WITH an existing live linked observation:
    // (a) valid CAS preserves pending scope & unions sources [m0, m1, m2]
    // (b) stale CAS rejects pending scope AND excludes stale-only m1 from source_message_ids_json ([m0, m2])!
    for (const casMode of ['valid', 'stale'] as const) {
      for (const order of ['pending_first', 'budget_first'] as const) {
        using db = openDatabase(':memory:')
        const sessionId = initializePrimary(db, baseNow - 3 * dayMs)
        const m0 = addHumanTurn(db, sessionId, 'Initial Meilisearch exploration', baseNow - 2 * dayMs)
        const r0 = commitChatRadarDream(db, snapshotFor(db, baseNow - dayMs), {
          candidates: [{
            topicKey: 'topic:meili-live',
            title: 'Meilisearch Live',
            anchor: 'Initial pending',
            entityKind: 'topic',
            entityId: null,
            publicSearchQuery: null,
            basis: 'independent_recurring_interest',
            evidenceMessageIds: [m0.id],
            shouldSaveInterestMemory: true,
            shouldTrackPublicWatch: false,
            pendingObservation: { kind: 'ongoing_fact', bucket: 'memory', draftFact: 'Initial draft', scopeNote: null },
          }],
          memoryEdits: [],
          resolutions: [],
          now: baseNow - dayMs,
          redact,
        })
        expect(r0.observationsProposed).toBe(1)
        const priorObs = db.prepare("SELECT id, draft_fact, scope_note, updated_at_ms FROM memory_observations WHERE origin = 'chat_radar'")
          .get() as { id: string; draft_fact: string; scope_note: string | null; updated_at_ms: number }

        fillCoreMemoryToCapacity(db, 0.98)
        const m1 = addHumanTurn(db, sessionId, `Pending note (${casMode})`, baseNow - 2 * hourMs)
        const m2 = addHumanTurn(db, sessionId, 'Committed note hitting budget', baseNow - hourMs)

        const pendingCand = {
          opId: `op-pend-${casMode}`,
          topicKey: 'topic:meili-live',
          title: 'Meilisearch Live',
          anchor: 'Pending sibling note',
          entityKind: 'topic',
          entityId: null,
          publicSearchQuery: null,
          basis: 'independent_recurring_interest' as const,
          evidenceMessageIds: [m1.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: false,
          expectedLinkedObservation: {
            id: priorObs.id,
            draftFact: priorObs.draft_fact,
            scopeNote: priorObs.scope_note,
            updatedAtMs: casMode === 'valid' ? priorObs.updated_at_ms : 123,
          },
          pendingObservation: {
            kind: 'ongoing_fact' as const,
            bucket: 'memory' as const,
            draftFact: `${casMode} overwrite`,
            scopeNote: casMode === 'valid' ? 'Valid live scope' : 'Stale scope',
          },
        }
        const budgetCand = {
          opId: 'op-budg-live',
          topicKey: 'topic:meili-live',
          title: 'Meilisearch Live',
          anchor: 'Committed note',
          entityKind: 'topic',
          entityId: null,
          publicSearchQuery: null,
          basis: 'independent_recurring_interest' as const,
          evidenceMessageIds: [m2.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: false,
          expectedLinkedObservation: {
            id: priorObs.id,
            draftFact: priorObs.draft_fact,
            scopeNote: priorObs.scope_note,
            updatedAtMs: priorObs.updated_at_ms,
          },
          memoryEdit: {
            op: 'add' as const,
            bucket: 'memory' as const,
            category: 'ongoing_fact' as const,
            content: 'Migrating docs search to Meilisearch cluster ' + 'm'.repeat(160),
            sourceMessageIds: [m0.id, m2.id],
          },
        }
        commitChatRadarDream(db, snapshotFor(db, baseNow), {
          candidates: order === 'pending_first' ? [pendingCand, budgetCand] : [budgetCand, pendingCand],
          memoryEdits: [],
          resolutions: [],
          now: baseNow,
          redact,
        })

        const rows = db.prepare("SELECT id, draft_fact, scope_note, source_message_ids_json FROM memory_observations WHERE origin = 'chat_radar'")
          .all() as Array<{ id: string; draft_fact: string; scope_note: string; source_message_ids_json: string }>
        expect(rows).toHaveLength(1)
        expect(rows[0]!.id).toBe(priorObs.id)
        if (casMode === 'valid') {
          expect(rows[0]!.scope_note).toBe('deferred:budget_exceeded | Valid live scope')
          expect(JSON.parse(rows[0]!.source_message_ids_json)).toEqual([m0.id, m1.id, m2.id])
        } else {
          expect(rows[0]!.scope_note).toBe('deferred:budget_exceeded')
          expect(JSON.parse(rows[0]!.source_message_ids_json)).toEqual([m0.id, m2.id])
          // Subsequent second valid deferred commit MUST NOT re-acquire rejected stale m1 from candidate row!
          const mNew = addHumanTurn(db, sessionId, 'Second deferred note after stale CAS', baseNow + 10_000)
          const candAfter1 = db.prepare("SELECT evidence_message_ids_json FROM chat_interest_candidates WHERE topic_key = 'topic:meili-live'")
            .get() as { evidence_message_ids_json: string }
          expect(JSON.parse(candAfter1.evidence_message_ids_json)).toEqual([m0.id, m2.id])
          const obsAfter1 = db.prepare('SELECT id, draft_fact, scope_note, updated_at_ms FROM memory_observations WHERE id = ?')
            .get(priorObs.id) as { id: string; draft_fact: string; scope_note: string | null; updated_at_ms: number }
          commitChatRadarDream(db, snapshotFor(db, baseNow + 20_000), {
            candidates: [{
              opId: 'op-budg-second',
              topicKey: 'topic:meili-live',
              title: 'Meilisearch Live',
              anchor: 'Second deferred note',
              entityKind: 'topic',
              entityId: null,
              publicSearchQuery: null,
              basis: 'independent_recurring_interest',
              evidenceMessageIds: [mNew.id],
              shouldSaveInterestMemory: true,
              shouldTrackPublicWatch: false,
              expectedLinkedObservation: {
                id: obsAfter1.id,
                draftFact: obsAfter1.draft_fact,
                scopeNote: obsAfter1.scope_note,
                updatedAtMs: obsAfter1.updated_at_ms,
              },
              memoryEdit: {
                op: 'add',
                bucket: 'memory',
                category: 'ongoing_fact',
                content: 'Migrating docs search to Meilisearch v2 cluster ' + 'n'.repeat(160),
                sourceMessageIds: [mNew.id],
              },
            }],
            memoryEdits: [],
            resolutions: [],
            now: baseNow + 20_000,
            redact,
          })
          const rows2 = db.prepare('SELECT source_message_ids_json FROM memory_observations WHERE id = ?')
            .get(priorObs.id) as { source_message_ids_json: string }
          expect(JSON.parse(rows2.source_message_ids_json)).toEqual([m0.id, m2.id, mNew.id])
        }
      }
    }

    // valid_pending -> stale_pending: even when validPending puts obsId in inBatchObsIds, stalePending is skipped and its scope/ID/timestamp never leak!
    {
      using db = openDatabase(':memory:')
      const sessionId = initializePrimary(db, baseNow - 3 * dayMs)
      const m0 = addHumanTurn(db, sessionId, 'Initial valid_pending -> stale_pending', baseNow - 2 * dayMs)
      commitChatRadarDream(db, snapshotFor(db, baseNow - dayMs), {
        candidates: [{
          topicKey: 'topic:vp-sp',
          title: 'VP SP',
          anchor: 'Init',
          entityKind: 'topic',
          entityId: null,
          publicSearchQuery: null,
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [m0.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: false,
          pendingObservation: { kind: 'ongoing_fact', bucket: 'memory', draftFact: 'Init draft', scopeNote: null },
        }],
        memoryEdits: [],
        resolutions: [],
        now: baseNow - dayMs,
        redact,
      })
      const priorObs = db.prepare("SELECT id, draft_fact, scope_note, updated_at_ms FROM memory_observations WHERE origin = 'chat_radar'")
        .get() as { id: string; draft_fact: string; scope_note: string | null; updated_at_ms: number }

      const mValid = addHumanTurn(db, sessionId, 'Valid sibling pending', baseNow - 2 * hourMs)
      const mStale = addHumanTurn(db, sessionId, 'Stale sibling pending', baseNow - 10_000) // newer timestamp!
      commitChatRadarDream(db, snapshotFor(db, baseNow), {
        candidates: [
          {
            opId: 'vp-1',
            topicKey: 'topic:vp-sp',
            title: 'VP SP',
            anchor: 'Valid sibling',
            entityKind: 'topic',
            entityId: null,
            publicSearchQuery: null,
            basis: 'independent_recurring_interest',
            evidenceMessageIds: [mValid.id],
            shouldSaveInterestMemory: true,
            shouldTrackPublicWatch: false,
            expectedLinkedObservation: {
              id: priorObs.id,
              draftFact: priorObs.draft_fact,
              scopeNote: priorObs.scope_note,
              updatedAtMs: priorObs.updated_at_ms,
            },
            pendingObservation: { kind: 'ongoing_fact', bucket: 'memory', draftFact: 'Valid updated draft', scopeNote: 'Valid scope' },
          },
          {
            opId: 'sp-2',
            topicKey: 'topic:vp-sp',
            title: 'VP SP',
            anchor: 'Stale sibling',
            entityKind: 'topic',
            entityId: null,
            publicSearchQuery: null,
            basis: 'independent_recurring_interest',
            evidenceMessageIds: [mStale.id],
            shouldSaveInterestMemory: true,
            shouldTrackPublicWatch: false,
            expectedLinkedObservation: {
              id: priorObs.id,
              draftFact: priorObs.draft_fact,
              scopeNote: priorObs.scope_note,
              updatedAtMs: 123, // stale mismatch!
            },
            pendingObservation: { kind: 'ongoing_fact', bucket: 'memory', draftFact: 'Stale overwrite draft', scopeNote: 'Stale poison scope' },
          },
        ],
        memoryEdits: [],
        resolutions: [],
        now: baseNow,
        redact,
      })

      const obsAfter = db.prepare('SELECT id, draft_fact, scope_note, source_message_ids_json, updated_at_ms FROM memory_observations WHERE id = ?')
        .get(priorObs.id) as { id: string; draft_fact: string; scope_note: string | null; source_message_ids_json: string; updated_at_ms: number }
      expect(obsAfter.draft_fact).toBe('Valid updated draft')
      expect(obsAfter.scope_note).toBe('Valid scope')
      expect(JSON.parse(obsAfter.source_message_ids_json)).toEqual([m0.id, mValid.id])
      const candAfter = db.prepare("SELECT evidence_message_ids_json, last_evidence_at_ms FROM chat_interest_candidates WHERE topic_key = 'topic:vp-sp'")
        .get() as { evidence_message_ids_json: string; last_evidence_at_ms: number }
      expect(JSON.parse(candAfter.evidence_message_ids_json)).toEqual([m0.id, mValid.id])
      expect(candAfter.last_evidence_at_ms).toBe(mValid.createdAtMs) // newer stale mStale did NOT extend TTL!

      // Subsequent deferred commit also excludes mStale
      fillCoreMemoryToCapacity(db, 0.98)
      const mNext = addHumanTurn(db, sessionId, 'Subsequent deferred after vp-sp', baseNow + 10_000)
      commitChatRadarDream(db, snapshotFor(db, baseNow + 20_000), {
        candidates: [{
          opId: 'vp-sp-deferred',
          topicKey: 'topic:vp-sp',
          title: 'VP SP',
          anchor: 'Deferred follow-up',
          entityKind: 'topic',
          entityId: null,
          publicSearchQuery: null,
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [mNext.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: false,
          expectedLinkedObservation: {
            id: obsAfter.id,
            draftFact: obsAfter.draft_fact,
            scopeNote: obsAfter.scope_note,
            updatedAtMs: obsAfter.updated_at_ms,
          },
          memoryEdit: {
            op: 'add',
            bucket: 'memory',
            category: 'ongoing_fact',
            content: 'Final deferred VP SP fact ' + 'v'.repeat(160),
            sourceMessageIds: [mNext.id],
          },
        }],
        memoryEdits: [],
        resolutions: [],
        now: baseNow + 20_000,
        redact,
      })
      const obsFinal = db.prepare('SELECT source_message_ids_json FROM memory_observations WHERE id = ?')
        .get(priorObs.id) as { source_message_ids_json: string }
      expect(JSON.parse(obsFinal.source_message_ids_json)).toEqual([m0.id, mValid.id, mNext.id])
    }
  })

  it('B2-4: P1-D full DB & Service deferred-marker forget isolation and raw scope_note CAS equality', async () => {
    const dir = tempDir('hch-p1d-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 3 * dayMs)
    const session2 = initializePrimary(db, baseNow - 2 * dayMs)

    const mA = addHumanTurn(db, sessionId, 'Deferred A fact about Redis', baseNow - 2 * dayMs)
    const mB1 = addHumanTurn(db, sessionId, 'Deferred B fact about Postgres', baseNow - 2 * dayMs + 1000)
    const mB2 = addHumanTurn(db, session2, 'Confirming Deferred B Postgres migration', baseNow - hourMs)

    let obsAId = ''
    let obsBId = ''
    let obsSecretId = ''
    transaction(db, () => {
      const r1 = applyObservationCommitOps(db, {
        ops: [
          { op: 'propose', opId: 'pA', origin: 'review', kind: 'ongoing_fact', bucket: 'memory', draftFact: 'Deferred A: Redis cache cluster', scopeNote: 'deferred:budget_exceeded', sourceMessageIds: [mA.id], rawSourceMessageIds: [mA.id] },
          { op: 'propose', opId: 'pB', origin: 'review', kind: 'ongoing_fact', bucket: 'memory', draftFact: 'Deferred B: Postgres 17 migration', scopeNote: 'deferred:budget_exceeded', sourceMessageIds: [mB1.id], rawSourceMessageIds: [mB1.id] },
          { op: 'propose', opId: 'pSec', origin: 'review', kind: 'ongoing_fact', bucket: 'memory', draftFact: 'Deferred S: secret project', scopeNote: 'deferred:budget_exceeded | secret scope alpha', sourceMessageIds: [mB2.id], rawSourceMessageIds: [mB2.id] },
        ],
        dispositions: [],
        visibleObservationIds: new Set(),
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - dayMs,
        redact,
      })
      expect(r1.proposed).toBe(3)
    })
    const rows = db.prepare('SELECT id, draft_fact FROM memory_observations').all() as Array<{ id: string; draft_fact: string }>
    obsAId = rows.find((r) => r.draft_fact.includes('Deferred A'))!.id
    obsBId = rows.find((r) => r.draft_fact.includes('Deferred B'))!.id
    obsSecretId = rows.find((r) => r.draft_fact.includes('Deferred S'))!.id

    expect(stripDeferredBudgetMarker('deferred:budget_exceeded')).toBeNull()
    expect(stripDeferredBudgetMarker('deferred:budget_exceeded | secret scope alpha')).toBe('secret scope alpha')

    // Forget deferred A and deferred S (with meaningful scope 'secret scope alpha')
    const revForget = memoryRevision(db) + 1
    transaction(db, () => {
      forgetMemoryObservationInTx(db, {
        observationId: obsAId,
        revision: revForget,
        now: baseNow - 5000,
        author: { kind: 'reviewer' },
        redact,
      })
      forgetMemoryObservationInTx(db, {
        observationId: obsSecretId,
        revision: revForget + 1,
        now: baseNow - 4000,
        author: { kind: 'reviewer' },
        redact,
      })
    })

    // Sync obsB's guard_checked_forget_revision via sweepForgottenChatRadar (no false positive on deferred:budget_exceeded!)
    const sweepRes = await sweepForgottenChatRadar(db, {
      channel: noopChannel(),
      shutdown: new AbortController().signal,
      vault,
      now: () => baseNow - 3000,
    })
    expect(['clean', 'swept']).toContain(sweepRes)
    expect(readPendingObservationsForForgetSweep(db, latestForgetRevision(db))).toEqual([])

    const obsB = db.prepare('SELECT * FROM memory_observations WHERE id = ?').get(obsBId) as {
      status: string; draft_fact: string; scope_note: string; updated_at_ms: number; guard_checked_forget_revision: number
    }
    expect(obsB.status).toBe('provisional')

    // filterGuardedObservationOps & verifyPendingRadarObservations allow B's promote op AND future deferred C!
    const filtered = await filterGuardedObservationOps(db, [
      {
        op: 'propose',
        opId: 'pC',
        origin: 'review',
        kind: 'ongoing_fact',
        bucket: 'memory',
        draftFact: 'Deferred C: DuckDB analytics',
        scopeNote: 'deferred:budget_exceeded',
        sourceMessageIds: [mB2.id],
        rawSourceMessageIds: [mB2.id],
      },
      {
        op: 'promote',
        opId: 'promBFilter',
        observationId: obsBId,
        memoryOperationId: 'memPromBFilter',
        combinedSourceMessageIds: [mB1.id],
        rawSourceMessageIds: [mB1.id],
      },
    ], [{
      id: obsBId,
      origin: 'review',
      kind: 'ongoing_fact',
      bucket: 'memory',
      draftFact: obsB.draft_fact,
      scopeNote: obsB.scope_note,
      sourceMessageIds: [mB1.id],
      sessionIds: [sessionId],
      episodeKeys: [],
      sessionId,
      status: 'provisional',
      promotedItemId: null,
      guardCheckedForgetRevision: obsB.guard_checked_forget_revision,
      createdAtMs: baseNow - dayMs,
      updatedAtMs: obsB.updated_at_ms,
      expiresAtMs: baseNow + dayMs,
    }], { channel: noopChannel(), shutdown: new AbortController().signal, vault }, { redact })
    expect(filtered.ops.map((o) => o.opId)).toEqual(['pC', 'promBFilter'])

    const pendingVerify = await verifyPendingRadarObservations(db, [{
      key: 'kB',
      pending: { kind: 'ongoing_fact', bucket: 'memory', draftFact: 'Deferred C: DuckDB analytics', scopeNote: 'deferred:budget_exceeded' },
      existingObservation: { draftFact: obsB.draft_fact, scopeNote: obsB.scope_note },
    }], { channel: noopChannel(), shutdown: new AbortController().signal, vault }, {
      redact,
      snapshotForgetRevision: latestForgetRevision(db),
    })
    expect(pendingVerify.status).toBe('ok')
    if (pendingVerify.status === 'ok') expect(pendingVerify.allowedKeys.has('kB')).toBe(true)

    // verifyObservationPromotionsBeforeNonForgetEdits allows B (does NOT false-block 'deferred:budget_exceeded')
    // AND enforces raw scope_note CAS equality AND blocks 'secret scope alpha'!
    const mB3 = addHumanTurn(db, session2, 'Reconfirming Postgres 17', baseNow - 2000)
    const casOk = verifyObservationPromotionsBeforeNonForgetEdits(db, {
      nonForgetEdits: [{
        origIndex: 0,
        operationId: 'promB',
        edit: { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: obsB.draft_fact },
      }],
      promoteSnapshots: new Map([['promB', {
        observationId: obsBId,
        expectedDraftFact: obsB.draft_fact,
        expectedScopeNote: obsB.scope_note,
        expectedUpdatedAtMs: obsB.updated_at_ms,
        newSourceMessageIds: [mB3.id],
      }]]),
      forgetFence: latestForgetRevision(db),
      sameBatchForgetDigests: new Set(),
      sameBatchForgottenMessageIds: new Set(),
      now: baseNow,
      redact,
    })
    expect(casOk.cancelledOperationIds.size).toBe(0)

    // Raw scope_note CAS mismatch MUST cancel
    const casMismatch = verifyObservationPromotionsBeforeNonForgetEdits(db, {
      nonForgetEdits: [{
        origIndex: 0,
        operationId: 'promB',
        edit: { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: obsB.draft_fact },
      }],
      promoteSnapshots: new Map([['promB', {
        observationId: obsBId,
        expectedDraftFact: obsB.draft_fact,
        expectedScopeNote: null, // stripped/mismatched!
        expectedUpdatedAtMs: obsB.updated_at_ms,
        newSourceMessageIds: [mB3.id],
      }]]),
      forgetFence: latestForgetRevision(db),
      sameBatchForgetDigests: new Set(),
      sameBatchForgottenMessageIds: new Set(),
      now: baseNow,
      redact,
    })
    expect(casMismatch.cancelledOperationIds.has('promB')).toBe(true)

    // 'secret scope alpha' guard blocks another observation carrying 'deferred:budget_exceeded | secret scope alpha'
    let obsSec2Id = ''
    transaction(db, () => {
      db.prepare(`
        INSERT INTO memory_observations (
          id, origin, kind, bucket, draft_fact, scope_note, source_message_ids_json,
          session_ids_json, episode_keys_json, session_id, status, promoted_item_id,
          guard_checked_forget_revision, created_at_ms, updated_at_ms, expires_at_ms
        ) VALUES (?, 'review', 'ongoing_fact', 'memory', 'Unrelated fact', 'deferred:budget_exceeded | secret scope alpha', ?, ?, ?, ?, 'provisional', NULL, ?, ?, ?, ?)
      `).run(
        randomUUID(), JSON.stringify([mB3.id]), JSON.stringify([session2]), JSON.stringify([`${session2}:2026-12-18:0`]),
        session2, latestForgetRevision(db), baseNow - 1000, baseNow - 1000, baseNow + dayMs,
      )
    })
    obsSec2Id = (db.prepare("SELECT id FROM memory_observations WHERE draft_fact = 'Unrelated fact'").get() as { id: string }).id
    const casSecBlocked = verifyObservationPromotionsBeforeNonForgetEdits(db, {
      nonForgetEdits: [{
        origIndex: 0,
        operationId: 'promSec',
        edit: { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Unrelated fact' },
      }],
      promoteSnapshots: new Map([['promSec', {
        observationId: obsSec2Id,
        expectedDraftFact: 'Unrelated fact',
        expectedScopeNote: 'deferred:budget_exceeded | secret scope alpha',
        newSourceMessageIds: [mB3.id],
      }]]),
      forgetFence: latestForgetRevision(db),
      sameBatchForgetDigests: new Set(),
      sameBatchForgottenMessageIds: new Set(),
      now: baseNow,
      redact,
    })
    expect(casSecBlocked.cancelledReasons.get('promSec')?.status).toBe('guard_blocked')
  })

  it('B2-5: P1-6 CAS-verified complete provenance preservation (dead promoted_watch + live linked obs mOld + mNew -> [mOld, mNew])', () => {
    using db = openDatabase(':memory:')
    const tOld = baseNow - 3 * dayMs
    const tNew = baseNow - hourMs
    const sessionId = initializePrimary(db, tOld - hourMs)

    const mOld = addHumanTurn(db, sessionId, 'Old evidence on dead watch', tOld)
    const mNew = addHumanTurn(db, sessionId, 'New evidence hitting budget', tNew)
    db.prepare('UPDATE memory_review_watermarks SET radar_dreamed_through_seq = ? WHERE session_id = ?').run(mOld.seq, sessionId)

    const obsId = randomUUID()
    db.prepare(`
      INSERT INTO memory_observations (
        id, origin, kind, bucket, draft_fact, scope_note, source_message_ids_json,
        session_ids_json, episode_keys_json, session_id, status, promoted_item_id,
        guard_checked_forget_revision, created_at_ms, updated_at_ms, expires_at_ms
      ) VALUES (?, 'chat_radar', 'ongoing_fact', 'memory', 'Old draft', NULL, ?, ?, ?, ?, 'provisional', NULL, 0, ?, ?, ?)
    `).run(obsId, JSON.stringify([mOld.id]), JSON.stringify([sessionId]), JSON.stringify([`${sessionId}:2026-12-15:0`]), sessionId, tOld, tOld, baseNow + 10 * dayMs)

    const candId = randomUUID()
    db.prepare(`
      INSERT INTO chat_interest_candidates (
        id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
        evidence_message_ids_json, episode_keys_json, merged_topic_hashes_json, linked_observation_id,
        first_evidence_at_ms, last_evidence_at_ms, expires_at_ms, guard_checked_forget_revision, status, updated_at_ms
      ) VALUES (?, 'topic:dead-pw', 'Dead PW', 'Anchor', 'topic', NULL, NULL, ?, ?, '[]', ?, ?, ?, ?, 0, 'promoted_watch', ?)
    `).run(candId, JSON.stringify([mOld.id]), JSON.stringify([`${sessionId}:2026-12-15:0`]), obsId, tOld, tOld, baseNow + 10 * dayMs, tOld)

    fillCoreMemoryToCapacity(db, 0.98)
    commitChatRadarDream(db, snapshotFor(db, baseNow), {
      candidates: [{
        topicKey: 'topic:dead-pw',
        title: 'Dead PW',
        anchor: 'New anchor',
        entityKind: 'topic',
        entityId: null,
        publicSearchQuery: null,
        basis: 'independent_recurring_interest',
        evidenceMessageIds: [mNew.id],
        shouldSaveInterestMemory: true,
        shouldTrackPublicWatch: false,
        expectedLinkedObservation: {
          id: obsId,
          draftFact: 'Old draft',
          scopeNote: null,
          updatedAtMs: tOld,
        },
        memoryEdit: {
          op: 'add',
          bucket: 'memory',
          category: 'ongoing_fact',
          content: 'Updated ongoing fact preserved across dead promoted_watch ' + 'p'.repeat(160),
          sourceMessageIds: [mNew.id],
        },
      }],
      memoryEdits: [],
      resolutions: [],
      now: baseNow,
      redact,
    })

    const obsRow = db.prepare('SELECT source_message_ids_json, scope_note FROM memory_observations WHERE id = ?').get(obsId) as {
      source_message_ids_json: string; scope_note: string
    }
    expect(obsRow.scope_note).toBe('deferred:budget_exceeded')
    expect(JSON.parse(obsRow.source_message_ids_json)).toEqual([mOld.id, mNew.id])
  })

  it('B2-6: P1-E direct mixed-forget commit cancels suppressed candidate edit BEFORE applyMemoryEdits writes it', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 2 * dayMs)
    const mMem = addHumanTurn(db, sessionId, 'User owns a secret blue bike', baseNow - dayMs)
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'memory',
      category: 'ongoing_fact',
      factKey: 'bike_fact',
      content: 'Owns a blue bike',
      sourceMessageIds: [mMem.id],
    }], { snapshotRevision: memoryRevision(db), now: baseNow - dayMs, author: { kind: 'router' }, redact })
    const itemToForget = readMemory(db).items.find((i) => i.factKey === 'bike_fact')!

    const mCand = addHumanTurn(db, sessionId, 'Riding the blue bike again', baseNow - hourMs)
    const candId = randomUUID()
    db.prepare(`
      INSERT INTO chat_interest_candidates (
        id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
        evidence_message_ids_json, episode_keys_json, merged_topic_hashes_json,
        first_evidence_at_ms, last_evidence_at_ms, expires_at_ms, guard_checked_forget_revision, status, updated_at_ms
      ) VALUES (?, 'topic:blue-bike', 'Owns a blue bike', 'Bike', 'topic', 'blue bike', NULL, ?, ?, '[]', ?, ?, ?, 0, 'active', ?)
    `).run(candId, JSON.stringify([mMem.id]), JSON.stringify([`${sessionId}:2026-12-17:0`]), baseNow - dayMs, baseNow - dayMs, baseNow + 10 * dayMs, baseNow - dayMs)

    fillCoreMemoryToCapacity(db, 0.98)
    const res = commitChatRadarDream(db, snapshotFor(db, baseNow), {
      candidates: [{
        topicKey: 'topic:blue-bike',
        title: 'Owns a blue bike',
        anchor: 'Blue bike commute',
        entityKind: 'topic',
        entityId: 'blue bike',
        publicSearchQuery: null,
        basis: 'independent_recurring_interest',
        evidenceMessageIds: [mCand.id],
        shouldSaveInterestMemory: true,
        shouldTrackPublicWatch: false,
        memoryEdit: {
          op: 'add',
          bucket: 'memory',
          category: 'ongoing_fact',
          content: 'Commuting daily on blue bike',
          sourceMessageIds: [mCand.id],
        },
      }],
      memoryEdits: [{
        op: 'forget',
        bucket: 'memory',
        targets: [itemToForget.id],
      }],
      resolutions: [],
      now: baseNow,
      redact,
    })

    expect(res.candidatesUpserted).toBe(0)
    expect(readMemory(db).items.some((i) => i.content.includes('blue bike'))).toBe(false)
    expect(db.prepare("SELECT status, title, evidence_message_ids_json FROM chat_interest_candidates WHERE id = ?").get(candId)).toEqual({
      status: 'suppressed',
      title: '',
      evidence_message_ids_json: '[]',
    })
    expect(db.prepare("SELECT count(*) AS cnt FROM memory_observations WHERE origin = 'chat_radar'").get()).toEqual({ cnt: 0 })

    // P0-1 + P1-1 + P1-2 with an ACTIVE visible candidate (no candidate_invalid_or_empty drop!):
    // (1) item.anchor & watchPlan.userContextAnchor matching forgotten text blocked (P0-1)
    // (2) item.topicKey & watchPlan.linkReason matching forgotten text blocked -> 0 watch_links / 0 leaked topic_key (P0-1)
    // (3) innocuous sibling memory edit targeting same suppressed candidate cancelled (P1-1)
    // (4) resolve + forget suppresses primary + merged alias hash (P1-2), AND TTL expiration + forget suppresses primary + merged alias hash (P1-2)
    reconcileAmbientSources(db, [{
      connectorKind: 'composio', accountId: 'gmail', connectedAccountId: 'ext-box', label: 'External',
      tools: { GMAIL_FETCH_EMAILS: 'v1' }, scope: 'gmail_sent_v1', scopeHint: 'Sent mail',
    }], baseNow)
    const extGrant = ambientGrants(db).find((g) => g.id !== CHAT_AMBIENT_GRANT_ID)!
    changeAmbientGrant(db, extGrant.id, { grantGeneration: extGrant.grantGeneration, action: 'approve' }, baseNow)
    const extPlan = makePlan('External Topic', 'external topic query')
    commitAmbientPage(db, getAmbientGrant(db, extGrant.id)!, {
      cursor: '{"after":1}',
      objects: [{
        id: 'ext-msg-1', version: 'v1', summary: 'Ext summary',
        question: { ...extPlan, kind: 'unanswered_question', title: 'Ext Q', approvalStatus: 'pending_approval', userContextAnchor: 'External watch' },
      }],
    }, baseNow + 100)
    const extWatchId = (db.prepare('SELECT id FROM watch_items WHERE source_grant_id = ?').get(extGrant.id) as { id: string }).id
    changeWatch(db, extWatchId, baseNow + 100, extPlan.resolvedPublicQuery)

    const mGreen = addHumanTurn(db, sessionId, 'User collects vintage green guitars', baseNow + 1000)
    commitMemoryEdits(db, [{
      op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'guitar_fact',
      content: 'Collects vintage green guitars', sourceMessageIds: [mGreen.id],
    }], { snapshotRevision: memoryRevision(db), now: baseNow + 1000, author: { kind: 'router' }, redact })
    const guitarItem = readMemory(db).items.find((i) => i.factKey === 'guitar_fact')!

    const mGuitarW = addHumanTurn(db, sessionId, 'Track guitar auctions', baseNow + 1500)
    const wGuitarPlan = makePlan('Acoustic Hobby', 'acoustic hobby auctions')
    commitChatFastWatches(db, { chatGrantGeneration: 1, forgetRevision: latestForgetRevision(db), decisionRevision: 0 }, {
      watches: [{
        topicKey: 'topic:guitar-watch',
        basis: 'explicit_tracking_request',
        plan: wGuitarPlan,
        evidenceMessageIds: [mGreen.id, mGuitarW.id],
        lastEvidenceAtMs: baseNow + 1500,
        episodeKeys: [`${sessionId}:2026-12-18:0`],
      }],
      resolutions: [],
      now: baseNow + 2000,
    })
    const wGuitarId = ambientWatches(db, baseNow + 2000).find((w) => w.publicSearchQuery === 'acoustic hobby auctions')!.id
    const guitarCand = db.prepare("SELECT id, updated_at_ms FROM chat_interest_candidates WHERE topic_key = 'topic:guitar-watch'")
      .get() as { id: string; updated_at_ms: number }
    const aliasHash = hashChatTopicKey('alias:guitar-old-alias')
    // Make guitarCand 'active' so it is strictly visible in visibleCandidateSnapshot!
    db.prepare("UPDATE chat_interest_candidates SET status = 'active', merged_topic_hashes_json = ? WHERE id = ?")
      .run(JSON.stringify([aliasHash]), guitarCand.id)

    // Also seed a soon-to-TTL-expire candidate with a merged alias hash for P1-2 TTL-expiration + forget!
    const mTtl = addHumanTurn(db, sessionId, 'Tracks antique violins too', baseNow + 2100)
    commitMemoryEdits(db, [{
      op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'violin_fact',
      content: 'Tracks antique violins', sourceMessageIds: [mTtl.id],
    }], { snapshotRevision: memoryRevision(db), now: baseNow + 2100, author: { kind: 'router' }, redact })
    const violinItem = readMemory(db).items.find((i) => i.factKey === 'violin_fact')!
    const ttlCandId = randomUUID()
    const ttlAliasHash = hashChatTopicKey('alias:violin-old-alias')
    db.prepare(`
      INSERT INTO chat_interest_candidates (
        id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
        evidence_message_ids_json, episode_keys_json, merged_topic_hashes_json,
        first_evidence_at_ms, last_evidence_at_ms, expires_at_ms, guard_checked_forget_revision, status, updated_at_ms
      ) VALUES (?, 'topic:violin-ttl', 'Antique violins', 'Violin hobby', 'topic', NULL, NULL, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
    `).run(ttlCandId, JSON.stringify([mTtl.id]), JSON.stringify([`${sessionId}:2026-12-18:0`]), JSON.stringify([ttlAliasHash]), baseNow + 2100, baseNow + 2100, baseNow + 2500, latestForgetRevision(db), baseNow + 2100)

    const mInnocuous = addHumanTurn(db, sessionId, 'Also likes woodworking benches', baseNow + 3000)
    const snapG = snapshotFor(db, baseNow + 4000)
    expect(snapG.visibleCandidateSnapshot.has(guitarCand.id)).toBe(true)
    const telG = createAttemptTelemetryBuffer()

    const res2 = commitChatRadarDream(db, snapG, {
      candidates: [
        {
          opId: 'p01-anchor-only',
          topicKey: 'topic:guitar-watch',
          mergeIntoCandidateId: guitarCand.id,
          expectedUpdatedAtMs: guitarCand.updated_at_ms,
          title: 'Completely Harmless Title',
          anchor: 'Collects vintage green guitars', // P0-1: matches forgotten text ONLY via item.anchor!
          entityKind: 'topic',
          entityId: 'harmless_id',
          publicSearchQuery: null,
          basis: 'explicit_tracking_request',
          evidenceMessageIds: [mInnocuous.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: false,
        },
        {
          opId: 'p11-innocuous-sibling',
          topicKey: 'topic:guitar-watch',
          mergeIntoCandidateId: guitarCand.id,
          expectedUpdatedAtMs: guitarCand.updated_at_ms,
          title: 'Totally Innocuous Sibling',
          anchor: 'Woodworking hobby',
          entityKind: 'topic',
          entityId: null,
          publicSearchQuery: null,
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [mInnocuous.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: false,
          memoryEdit: {
            op: 'add',
            bucket: 'memory',
            category: 'ongoing_fact',
            content: 'Woodworking sibling fact that must be cancelled',
            sourceMessageIds: [mInnocuous.id],
          },
        },
      ],
      memoryEdits: [{ op: 'forget', bucket: 'memory', targets: [guitarItem.id, violinItem.id] }],
      resolutions: [{ watchId: wGuitarId, basis: 'explicit_resolution', evidenceMessageIds: [mInnocuous.id] }],
      now: baseNow + 4000,
      redact,
    }, telG)
    expect(telG.drops.candidate_invalid_or_empty ?? 0).toBe(0)
    expect(res2.watchesResolved).toBe(1)
    expect(res2.watchesCreated).toBe(0)
    expect(res2.candidatesUpserted).toBe(0)
    expect(readMemory(db).items.some((i) => i.content.includes('Woodworking sibling'))).toBe(false)
    expect(db.prepare('SELECT status FROM chat_interest_candidates WHERE id = ?').get(guitarCand.id)).toEqual({ status: 'suppressed' })
    expect(isCandidateTopicKeySuppressed(db, 'topic:guitar-watch')).toBe(true)
    expect(isCandidateTopicKeySuppressed(db, 'alias:guitar-old-alias')).toBe(true)
    expect(db.prepare('SELECT status FROM chat_interest_candidates WHERE id = ?').get(ttlCandId)).toEqual({ status: 'suppressed' })
    expect(isCandidateTopicKeySuppressed(db, 'topic:violin-ttl')).toBe(true)
    expect(isCandidateTopicKeySuppressed(db, 'alias:violin-old-alias')).toBe(true)

    // Isolated P0-1 single-field checks (each with distinct harmless fields/messages so NO other guard masks any individual field!):
    const seedSoloForget = (tag: string, factText: string, ts: number) => {
      const mSeed = addHumanTurn(db, sessionId, `Solo seed ${tag}`, ts)
      commitMemoryEdits(db, [{
        op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: `solo_${tag}`,
        content: factText, sourceMessageIds: [mSeed.id],
      }], { snapshotRevision: memoryRevision(db), now: ts, author: { kind: 'router' }, redact })
      const mem = readMemory(db).items.find((i) => i.factKey === `solo_${tag}`)!
      const mTrig = addHumanTurn(db, sessionId, `Harmless msg ${tag}`, ts + 500)
      return { mem, mTrig }
    }
    const isoA = seedSoloForget('a', 'Solo phrase alpha', baseNow + 10_000)
    const isoB = seedSoloForget('b', 'Solo phrase beta', baseNow + 12_000)
    const isoC = seedSoloForget('c', 'Solo phrase gamma', baseNow + 14_000)
    const isoD = seedSoloForget('d', 'Solo phrase delta', baseNow + 16_000)
    const isoE = seedSoloForget('e', 'solo_fact_key_epsilon', baseNow + 18_000)

    const telIso = createAttemptTelemetryBuffer()
    const resIso = commitChatRadarDream(db, snapshotFor(db, baseNow + 20_000), {
      candidates: [
        {
          opId: 'iso-item-anchor',
          topicKey: 'topic:iso-a',
          title: 'Harmless A',
          anchor: 'Solo phrase alpha', // ONLY item.anchor matches!
          entityKind: 'topic',
          entityId: 'iso_a',
          publicSearchQuery: null,
          basis: 'explicit_tracking_request',
          evidenceMessageIds: [isoA.mTrig.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: false,
        },
        {
          opId: 'iso-wp-anchor',
          topicKey: 'topic:iso-b',
          title: 'Harmless B',
          anchor: 'Harmless Anchor B',
          entityKind: 'topic',
          entityId: 'iso_b',
          publicSearchQuery: 'harmless b query',
          basis: 'explicit_tracking_request',
          evidenceMessageIds: [isoB.mTrig.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: true,
          watchPlan: makePlan('Harmless B', 'harmless b query', { userContextAnchor: 'Solo phrase beta' }), // ONLY watchPlan.userContextAnchor!
        },
        {
          opId: 'iso-topic-key',
          topicKey: 'Solo phrase gamma', // ONLY item.topicKey!
          title: 'Harmless C',
          anchor: 'Harmless Anchor C',
          entityKind: 'topic',
          entityId: 'iso_c',
          publicSearchQuery: null,
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [isoC.mTrig.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: false,
          memoryEdit: { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Innocuous C content', sourceMessageIds: [isoC.mTrig.id] },
        },
        {
          opId: 'iso-link-reason',
          topicKey: 'topic:iso-d',
          title: 'Harmless D',
          anchor: 'Harmless Anchor D',
          entityKind: 'topic',
          entityId: 'iso_d',
          publicSearchQuery: 'harmless d query',
          basis: 'explicit_tracking_request',
          evidenceMessageIds: [isoD.mTrig.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: true,
          watchPlan: makePlan('Harmless D', 'harmless d query', { linkToWatchId: extWatchId, linkReason: 'Solo phrase delta' }), // ONLY linkReason!
        },
        {
          opId: 'iso-fact-key',
          topicKey: 'topic:iso-e',
          title: 'Harmless E',
          anchor: 'Harmless Anchor E',
          entityKind: 'topic',
          entityId: 'iso_e',
          publicSearchQuery: null,
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [isoE.mTrig.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: false,
          memoryEdit: { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'solo_fact_key_epsilon', content: 'Innocuous E content', sourceMessageIds: [isoE.mTrig.id] }, // ONLY factKey!
        },
      ],
      memoryEdits: [{ op: 'forget', bucket: 'memory', targets: [isoA.mem.id, isoB.mem.id, isoC.mem.id, isoD.mem.id, isoE.mem.id] }],
      resolutions: [],
      now: baseNow + 20_000,
      redact,
    }, telIso)
    expect(resIso.candidatesUpserted).toBe(0)
    expect(resIso.watchesCreated).toBe(0)
    expect(resIso.memoriesApplied).toBe(1) // only the forget op itself applied; both candidate adds blocked!
    expect(telIso.drops.memory_write_guard_blocked).toBe(2)
    expect(db.prepare('SELECT count(*) AS cnt FROM watch_links').get()).toEqual({ cnt: 0 })
    expect(readMemory(db).items.some((i) => i.content.includes('Innocuous C content') || i.content.includes('Innocuous E content'))).toBe(false)

    // Top-level memoryEdits mixed-forget (candidates: []) with forgotten phrase in factKey is blocked inside applyMemoryEdits!
    const isoTop = seedSoloForget('top', 'top_level_forgotten_key', baseNow + 30_000)
    const telTop = createAttemptTelemetryBuffer()
    const resTop = commitChatRadarDream(db, snapshotFor(db, baseNow + 32_000), {
      candidates: [],
      memoryEdits: [
        { op: 'forget', bucket: 'memory', targets: [isoTop.mem.id] },
        { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'top_level_forgotten_key', content: 'Harmless top-level add content', sourceMessageIds: [isoTop.mTrig.id] },
      ],
      resolutions: [],
      now: baseNow + 32_000,
      redact,
    }, telTop)
    expect(resTop.memoriesApplied).toBe(1) // only forget applied; top-level factKey add blocked!
    expect(telTop.drops.memory_write_guard_blocked).toBe(1)
    expect(readMemory(db).items.some((i) => i.content.includes('Harmless top-level add content'))).toBe(false)
  })

  it('B2-7: same-candidate already promoted in batch + CAS-failed/tainted writes MUST NOT create deferred observation', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 2 * dayMs)
    const mA1 = addHumanTurn(db, sessionId, 'Promoting small preference alpha 1', baseNow - dayMs)
    const mA2 = addHumanTurn(db, sessionId, 'Promoting small preference alpha 2', baseNow - 2 * hourMs)
    const mB1 = addHumanTurn(db, sessionId, 'CAS observation message 1', baseNow - dayMs + 1000)
    const mB2 = addHumanTurn(db, sessionId, 'CAS observation message 2', baseNow - hourMs)
    const mT1 = addHumanTurn(db, sessionId, 'Forgotten token source message', baseNow - dayMs + 2000)
    const mT2 = addHumanTurn(db, sessionId, 'Attempted write on tainted token', baseNow - 30 * 60_000)

    // Seed forgotten guard for tainted write using ONLY mT1 (so A & B remain uncontaminated!)
    commitMemoryEdits(db, [{
      op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'taint_k', content: 'Forbidden secret token',
      sourceMessageIds: [mT1.id],
    }], { snapshotRevision: memoryRevision(db), now: baseNow - 2 * dayMs, author: { kind: 'router' }, redact })
    const tItem = readMemory(db).items.find((i) => i.factKey === 'taint_k')!
    forgetMemoryItem(db, tItem.id, baseNow - dayMs - 1000, redact)

    fillCoreMemoryToCapacity(db, 0.98)
    const smallFact = 'Small ongoing note'
    commitMemoryEdits(db, [{
      op: 'add', bucket: 'memory', category: 'ongoing_fact', content: smallFact, sourceMessageIds: [mA1.id],
    }], { snapshotRevision: memoryRevision(db), now: baseNow - 50_000, author: { kind: 'router' }, redact })
    const smallItem = readMemory(db).items.find((i) => i.content === smallFact)!

    // Candidate B: CAS-failed expectedLinkedObservation using uncontaminated mB1
    const liveObsId = randomUUID()
    db.prepare(`
      INSERT INTO memory_observations (
        id, origin, kind, bucket, draft_fact, scope_note, source_message_ids_json,
        session_ids_json, episode_keys_json, session_id, status, promoted_item_id,
        guard_checked_forget_revision, created_at_ms, updated_at_ms, expires_at_ms
      ) VALUES (?, 'chat_radar', 'ongoing_fact', 'memory', 'Actual draft', NULL, ?, ?, ?, ?, 'provisional', NULL, ?, ?, ?, ?)
    `).run(liveObsId, JSON.stringify([mB1.id]), JSON.stringify([sessionId]), JSON.stringify([`${sessionId}:2026-12-17:0`]), sessionId, latestForgetRevision(db), baseNow - 10_000, baseNow - 10_000, baseNow + dayMs)
    const candBId = randomUUID()
    db.prepare(`
      INSERT INTO chat_interest_candidates (
        id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
        evidence_message_ids_json, episode_keys_json, merged_topic_hashes_json, linked_observation_id,
        first_evidence_at_ms, last_evidence_at_ms, expires_at_ms, guard_checked_forget_revision, status, updated_at_ms
      ) VALUES (?, 'topic:cas-fail', 'CAS Fail', 'Anchor', 'topic', NULL, NULL, ?, ?, '[]', ?, ?, ?, ?, ?, 'active', ?)
    `).run(candBId, JSON.stringify([mB1.id]), JSON.stringify([`${sessionId}:2026-12-17:0`]), liveObsId, baseNow - dayMs, baseNow - dayMs, baseNow + dayMs, latestForgetRevision(db), baseNow - 10_000)

    const tel = createAttemptTelemetryBuffer()
    commitChatRadarDream(db, snapshotFor(db, baseNow), {
      candidates: [
        {
          opId: 'a1',
          topicKey: 'topic:same-cand-promo',
          title: 'Same cand',
          anchor: 'Promo succeeds',
          entityKind: 'topic',
          entityId: null,
          publicSearchQuery: null,
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [mA1.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: false,
          memoryEdit: { op: 'reinforce', bucket: 'memory', targets: [smallItem.handle!], sourceMessageIds: [mA1.id] },
        },
        {
          opId: 'a2',
          topicKey: 'topic:same-cand-promo',
          title: 'Same cand',
          anchor: 'Second edit budget exceeded',
          entityKind: 'topic',
          entityId: null,
          publicSearchQuery: null,
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [mA2.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: false,
          memoryEdit: { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Huge deferred fact ' + 'h'.repeat(200), sourceMessageIds: [mA1.id, mA2.id] },
        },
        {
          opId: 'b1',
          topicKey: 'topic:cas-fail',
          title: 'CAS Fail',
          anchor: 'Anchor',
          entityKind: 'topic',
          entityId: null,
          publicSearchQuery: null,
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [mB2.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: false,
          expectedLinkedObservation: { id: liveObsId, draftFact: 'Stale mismatched draft', scopeNote: null, updatedAtMs: baseNow - 10_000 },
          memoryEdit: { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Should fail CAS ' + 'c'.repeat(200), sourceMessageIds: [mB2.id] },
        },
        {
          opId: 'c1',
          topicKey: 'topic:tainted',
          title: 'Tainted',
          anchor: 'Anchor',
          entityKind: 'topic',
          entityId: null,
          publicSearchQuery: null,
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [mT2.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: false,
          memoryEdit: { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Forbidden secret token', sourceMessageIds: [mT2.id] },
        },
      ],
      memoryEdits: [],
      resolutions: [],
      now: baseNow,
      redact,
    }, tel)

    // Only liveObsId exists, and it was NOT converted to deferred:budget_exceeded!
    const allObs = db.prepare('SELECT id, scope_note FROM memory_observations').all() as Array<{ id: string; scope_note: string | null }>
    expect(allObs).toEqual([{ id: liveObsId, scope_note: null }])
    expect(tel.drops.memory_write_invalid_or_stale_target).toBe(1) // exact CAS mismatch branch executed!
    expect(db.prepare("SELECT status FROM chat_interest_candidates WHERE topic_key = 'topic:same-cand-promo'").get())
      .toEqual({ status: 'promoted_memory' })
  })

  it('B2-8: transaction rollback (chatDreamStaleAbort) atomically rolls back deferred obs, linked_observation_id, pressure flag & watermarks', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 2 * dayMs)
    fillCoreMemoryToCapacity(db, 0.98)
    const m1 = addHumanTurn(db, sessionId, 'Testing rollback atomicity', baseNow - dayMs)
    const m2 = addHumanTurn(db, sessionId, 'Second message', baseNow - hourMs)

    const snap = snapshotFor(db, baseNow)
    // Corrupt group's fromSeq so watermark CAS update fails AFTER deferred obs & pressure relief write, triggering chatDreamStaleAbort!
    snap.groups[0]!.fromSeq = 999
    const res = commitChatRadarDream(db, snap, {
      candidates: [{
        topicKey: 'topic:rollback',
        title: 'Rollback',
        anchor: 'Rollback anchor',
        entityKind: 'topic',
        entityId: null,
        publicSearchQuery: null,
        basis: 'independent_recurring_interest',
        evidenceMessageIds: [m1.id, m2.id],
        shouldSaveInterestMemory: true,
        shouldTrackPublicWatch: false,
        memoryEdit: {
          op: 'add',
          bucket: 'memory',
          category: 'ongoing_fact',
          content: 'Should roll back completely ' + 'r'.repeat(200),
          sourceMessageIds: [m1.id, m2.id],
        },
      }],
      memoryEdits: [],
      resolutions: [],
      now: baseNow,
      redact,
    })

    expect(res.status).toBe('stale')
    expect(db.prepare('SELECT count(*) AS cnt FROM memory_observations').get()).toEqual({ cnt: 0 })
    expect(db.prepare('SELECT count(*) AS cnt FROM chat_interest_candidates').get()).toEqual({ cnt: 0 })
    expect(isMemoryPressureReliefNeeded(db)).toBe(false)
    expect(db.prepare('SELECT radar_dreamed_through_seq FROM memory_review_watermarks WHERE session_id = ?').get(sessionId))
      .toEqual({ radar_dreamed_through_seq: 0 })
  })

  it('B2-9: pool quota (12) batch eviction ordering protects in-batch deferred obs while evicting oldest non-batch Radar obs', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 5 * dayMs)
    const m1 = addHumanTurn(db, sessionId, 'Seed obs message', baseNow - 4 * dayMs)
    const m2 = addHumanTurn(db, sessionId, 'Fresh deferred message', baseNow - hourMs)

    const existingIds: string[] = []
    for (let i = 0; i < maxChatRadarObservations; i++) {
      const id = randomUUID()
      existingIds.push(id)
      const ts = baseNow - 3 * dayMs + i * 1000
      db.prepare(`
        INSERT INTO memory_observations (
          id, origin, kind, bucket, draft_fact, scope_note, source_message_ids_json,
          session_ids_json, episode_keys_json, session_id, status, promoted_item_id,
          guard_checked_forget_revision, created_at_ms, updated_at_ms, expires_at_ms
        ) VALUES (?, 'chat_radar', 'ongoing_fact', 'memory', ?, NULL, ?, ?, ?, ?, 'provisional', NULL, 0, ?, ?, ?)
      `).run(id, `Old radar obs ${i}`, JSON.stringify([m1.id]), JSON.stringify([sessionId]), JSON.stringify([`${sessionId}:2026-12-14:0`]), sessionId, ts, ts, baseNow + 10 * dayMs)
    }

    fillCoreMemoryToCapacity(db, 0.98)
    commitChatRadarDream(db, snapshotFor(db, baseNow), {
      candidates: [{
        topicKey: 'topic:quota-protected',
        title: 'Protected',
        anchor: 'New deferred',
        entityKind: 'topic',
        entityId: null,
        publicSearchQuery: null,
        basis: 'independent_recurring_interest',
        evidenceMessageIds: [m1.id, m2.id],
        shouldSaveInterestMemory: true,
        shouldTrackPublicWatch: false,
        memoryEdit: {
          op: 'add',
          bucket: 'memory',
          category: 'ongoing_fact',
          content: 'Brand new protected deferred observation ' + 'p'.repeat(160),
          sourceMessageIds: [m1.id, m2.id],
        },
      }],
      memoryEdits: [],
      resolutions: [],
      now: baseNow,
      redact,
    })

    const provisional = db.prepare("SELECT id, scope_note FROM memory_observations WHERE origin = 'chat_radar' AND status = 'provisional'")
      .all() as Array<{ id: string; scope_note: string | null }>
    expect(provisional).toHaveLength(maxChatRadarObservations)
    expect(provisional.some((r) => r.scope_note === 'deferred:budget_exceeded')).toBe(true)
    expect(db.prepare('SELECT status FROM memory_observations WHERE id = ?').get(existingIds[0]!)).toEqual({ status: 'expired' })
  })

  it('B2-10: end-to-end capacity recovery (Core full -> Radar deferred + pressure relief -> Dream demotes to archival -> subsequent Radar/Dream promotes deferred obs with full sources)', async () => {
    const dir = tempDir('hch-b2-e2e-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 5 * dayMs)
    fillCoreMemoryToCapacity(db, 0.995)
    const oldItemToDemote = readTieredMemory(db).items.find((i) => i.bucket === 'memory')!

    const m1 = addHumanTurn(db, sessionId, 'Migrating search engine to Quickwit', baseNow - 2 * dayMs)
    const m2 = addHumanTurn(db, sessionId, 'Quickwit indexing pipeline live in staging', baseNow - dayMs)

    // Step 1: Radar Dream hits Core budget_exceeded -> saves deferred obs & sets pressure relief
    const deferredFact = 'Migrating search indexing pipeline to Quickwit cluster for distributed logs ' + 'k'.repeat(120)
    const dream1 = commitChatRadarDream(db, snapshotFor(db, baseNow - hourMs), {
      candidates: [{
        topicKey: 'topic:quickwit',
        title: 'Quickwit',
        anchor: 'Quickwit indexing pipeline',
        entityKind: 'topic',
        entityId: null,
        publicSearchQuery: null,
        basis: 'independent_recurring_interest',
        evidenceMessageIds: [m1.id, m2.id],
        shouldSaveInterestMemory: true,
        shouldTrackPublicWatch: false,
        memoryEdit: {
          op: 'add',
          bucket: 'memory',
          category: 'ongoing_fact',
          content: deferredFact,
          sourceMessageIds: [m1.id, m2.id],
        },
      }],
      memoryEdits: [],
      resolutions: [],
      now: baseNow - hourMs,
      redact,
    })
    expect(dream1.memoriesApplied).toBe(0)
    expect(isMemoryPressureReliefNeeded(db)).toBe(true)

    // Step 2: Memory Dream sees pressure & demotes oldItemToDemote to archival, freeing Core capacity
    const dreamChannel: ChatDreamDeps['channel'] = {
      available: () => true,
      async infer(_tier, _prompt, _signal, _usage, lane) {
        if (lane === 'background') {
          return JSON.stringify({
            operations: [{
              op: 'replace',
              bucket: 'memory',
              targets: [oldItemToDemote.handle],
              category: 'ongoing_fact',
              content: oldItemToDemote.content,
              tier: 'archival',
            }],
          })
        }
        return JSON.stringify({ matchedIds: [] })
      },
    }
    const dreamApplied = await runDream(db, {
      channel: dreamChannel,
      shutdown: new AbortController().signal,
      vault,
      now: () => baseNow - 30 * 60_000,
    })
    expect(dreamApplied).toBeGreaterThanOrEqual(1)
    expect(readTieredMemory(db).items.find((i) => i.content === oldItemToDemote.content)?.tier).toBe('archival')

    // Step 3: Subsequent Radar Dream promotes the deferred observation into Core memory_items with full memory_item_sources!
    const m3 = addHumanTurn(db, sessionId, 'Quickwit indexing pipeline verified in prod', baseNow)
    const radarChannel: ChatDreamDeps['channel'] = {
      available: () => true,
      async infer() {
        return JSON.stringify({
          candidateUpserts: [{
            topicKey: 'topic:quickwit',
            title: 'Quickwit',
            anchor: 'Quickwit indexing pipeline verified',
            entityKind: 'topic',
            entityId: null,
            publicSearchQuery: null,
            basis: 'independent_recurring_interest',
            evidenceMessageIds: [m3.id],
            shouldSaveInterestMemory: true,
            memoryAction: 'promote_new',
            memoryFact: deferredFact,
            shouldTrackPublicWatch: false,
          }],
          resolutions: [],
        })
      },
    }
    const radarApplied = await runChatRadarDream(db, {
      channel: radarChannel,
      shutdown: new AbortController().signal,
      vault,
      now: () => baseNow + 1000,
    })
    expect(radarApplied).toBe(1)

    const promotedItem = readMemory(db).items.find((i) => i.content === deferredFact)
    expect(promotedItem).toBeDefined()
    const itemSources = (db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ? ORDER BY message_id ASC')
      .all(promotedItem!.id) as Array<{ message_id: string }>).map((r) => r.message_id)
    expect(itemSources).toEqual([m1.id, m2.id, m3.id].sort())
    expect(db.prepare("SELECT status FROM memory_observations WHERE origin = 'chat_radar'").get()).toEqual({ status: 'promoted' })
    expect(db.prepare("SELECT linked_observation_id FROM chat_interest_candidates WHERE topic_key = 'topic:quickwit'").get())
      .toEqual({ linked_observation_id: null })
  })
})

describe('Stage 5 Guard & Coordination Probes (P1-4, P1-5, P1-7)', () => {
  it('P1-4: Dream preserves original mergeIntoWatchId for boundary lookup even after early same-batch resolution', () => {
    using db = openDatabase(':memory:')
    const t1 = baseNow - 2 * dayMs
    const tRes = baseNow - dayMs
    const sessionId = initializePrimary(db, t1 - hourMs)

    const m1 = addHumanTurn(db, sessionId, 'Track p14 original topic', t1)
    commitChatFastWatches(db, { chatGrantGeneration: 1, forgetRevision: 0, decisionRevision: 0 }, {
      watches: [{
        topicKey: 'topic:p14',
        basis: 'explicit_tracking_request',
        plan: makePlan('P14 Original', 'p14 original query'),
        evidenceMessageIds: [m1.id],
        lastEvidenceAtMs: t1,
        episodeKeys: [`${sessionId}:2026-12-16:0`],
      }],
      resolutions: [],
      now: t1 + 500,
    })
    const w1Id = ambientWatches(db, t1 + 500)[0]!.id
    const mPre = addHumanTurn(db, sessionId, 'Pre-resolution alias mention', tRes - 5000)
    const mRes = addHumanTurn(db, sessionId, 'Stop tracking P14', tRes)
    const mPostSameBatch = addHumanTurn(db, sessionId, 'Single casual mention under same-batch renamed identity', baseNow - 2000)

    const dream = commitChatRadarDream(db, snapshotFor(db, baseNow - 1000), {
      candidates: [
        {
          opId: 'p14-cross-commit-1',
          topicKey: 'topic:p14-renamed',
          title: 'Completely Renamed P14',
          anchor: 'Alias re-mention before resolution',
          entityKind: 'topic',
          entityId: 'completely_renamed_p14',
          publicSearchQuery: 'completely renamed p14 query',
          basis: 'explicit_tracking_request',
          evidenceMessageIds: [mPre.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: true,
          watchPlan: makePlan('Completely Renamed P14', 'completely renamed p14 query', { mergeIntoWatchId: w1Id }),
        },
        {
          opId: 'p14-samebatch-1',
          topicKey: 'topic:p14-renamed-samebatch',
          title: 'SameBatch Renamed P14',
          anchor: 'Alias re-mention before resolution',
          entityKind: 'topic',
          entityId: 'samebatch_renamed_p14',
          publicSearchQuery: 'samebatch renamed p14 query',
          basis: 'explicit_tracking_request',
          evidenceMessageIds: [mPre.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: true,
          watchPlan: makePlan('SameBatch Renamed P14', 'samebatch renamed p14 query', { mergeIntoWatchId: w1Id }),
        },
        {
          opId: 'p14-samebatch-2',
          topicKey: 'topic:p14-renamed-samebatch',
          title: 'SameBatch Renamed P14',
          anchor: 'Single casual post-res mention',
          entityKind: 'topic',
          entityId: 'samebatch_renamed_p14',
          publicSearchQuery: 'samebatch renamed p14 query',
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [mPostSameBatch.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: true,
          watchPlan: makePlan('SameBatch Renamed P14', 'samebatch renamed p14 query'),
          memoryEdit: {
            op: 'add',
            bucket: 'memory',
            category: 'ongoing_fact',
            content: 'Independent P14 memory fact across pre+post episodes',
            sourceMessageIds: [mPre.id, mPostSameBatch.id],
          },
        },
      ],
      memoryEdits: [],
      resolutions: [{ watchId: w1Id, basis: 'explicit_resolution', evidenceMessageIds: [mRes.id] }],
      now: baseNow - 1000,
      redact,
    })
    expect(dream.watchesResolved).toBe(1)
    expect(dream.watchesCreated).toBe(0)
    expect(dream.watchesMerged).toBe(0)
    expect(dream.memoriesApplied).toBe(1) // independent memory write STILL succeeds!
    expect(ambientWatches(db, baseNow - 1000)).toHaveLength(0)

    // Cross-commit follow-up: 1 fresh casual mention under renamed identity MUST ALSO create 0 watches!
    const mPostNext = addHumanTurn(db, sessionId, 'Single casual mention under renamed identity in next commit', baseNow)
    const dream2 = commitChatRadarDream(db, snapshotFor(db, baseNow + 1000), {
      candidates: [{
        topicKey: 'topic:p14-renamed',
        title: 'Completely Renamed P14',
        anchor: 'Follow-up single casual mention',
        entityKind: 'topic',
        entityId: 'completely_renamed_p14',
        publicSearchQuery: 'completely renamed p14 query',
        basis: 'independent_recurring_interest',
        evidenceMessageIds: [mPostNext.id],
        shouldSaveInterestMemory: false,
        shouldTrackPublicWatch: true,
        watchPlan: makePlan('Completely Renamed P14', 'completely renamed p14 query'),
      }],
      memoryEdits: [],
      resolutions: [],
      now: baseNow + 1000,
      redact,
    })
    expect(dream2.watchesCreated).toBe(0)
    expect(ambientWatches(db, baseNow + 1000)).toHaveLength(0)
  })

  it('P1-5: rejected pre-res explicit request & orphaned prior episodeKeys cannot promote a watch', () => {
    using db = openDatabase(':memory:')
    const t1 = baseNow - 3 * dayMs
    const tRes = baseNow - 2 * dayMs
    const tPost = baseNow - hourMs
    const sessionId = initializePrimary(db, t1 - hourMs)

    const m1 = addHumanTurn(db, sessionId, 'Track p15 library', t1)
    commitChatFastWatches(db, { chatGrantGeneration: 1, forgetRevision: 0, decisionRevision: 0 }, {
      watches: [{
        topicKey: 'topic:p15-a',
        basis: 'explicit_tracking_request',
        plan: makePlan('p15 library', 'p15 library release'),
        evidenceMessageIds: [m1.id],
        lastEvidenceAtMs: t1,
        episodeKeys: [`${sessionId}:2026-12-15:0`],
      }],
      resolutions: [],
      now: t1 + 500,
    })
    const w1Id = ambientWatches(db, t1 + 500)[0]!.id
    const mRes = addHumanTurn(db, sessionId, 'Stop tracking p15', tRes)
    commitChatFastWatches(db, { chatGrantGeneration: 1, forgetRevision: 0, decisionRevision: 0 }, {
      watches: [],
      resolutions: [{ watchId: w1Id, basis: 'explicit_resolution', evidenceMessageIds: [mRes.id] }],
      now: tRes + 500,
    })

    // (a) Pre-res explicit request (rejected) + same-batch single-episode casual mention on same candidate -> 0 watches!
    const mPre = addHumanTurn(db, sessionId, 'Track p15 library (pre-res)', tRes - 5000)
    const mPost = addHumanTurn(db, sessionId, 'Casual mention of p15 library post-res', tPost)

    // (b) Orphaned prior episodeKeys ['ep0'] with empty evidence_message_ids_json + single-episode post-res mention -> 0 watches!
    db.prepare(`
      INSERT INTO chat_interest_candidates (
        id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
        evidence_message_ids_json, episode_keys_json, merged_topic_hashes_json,
        first_evidence_at_ms, last_evidence_at_ms, expires_at_ms, guard_checked_forget_revision, status, updated_at_ms
      ) VALUES (?, 'topic:p15-orphan', 'p15 orphan', 'Orphan', 'topic', 'p15 orphan', 'p15 orphan release', '[]', '["ep0"]', '[]', ?, ?, ?, 0, 'active', ?)
    `).run(randomUUID(), t1, t1, baseNow + 10 * dayMs, t1)
    const mOrphanPost = addHumanTurn(db, sessionId, 'Single casual mention for orphan topic', tPost + 500)

    const dream = commitChatRadarDream(db, snapshotFor(db, baseNow), {
      candidates: [
        {
          opId: 'p15a-pre-explicit',
          topicKey: 'topic:p15-a',
          title: 'p15 library',
          anchor: 'Pre-res explicit',
          entityKind: 'topic',
          entityId: 'p15 library release',
          publicSearchQuery: 'p15 library release',
          basis: 'explicit_tracking_request',
          evidenceMessageIds: [mPre.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: true,
          watchPlan: makePlan('p15 library', 'p15 library release'),
        },
        {
          opId: 'p15a-post-casual',
          topicKey: 'topic:p15-a',
          title: 'p15 library',
          anchor: 'Post-res casual',
          entityKind: 'topic',
          entityId: 'p15 library release',
          publicSearchQuery: 'p15 library release',
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [mPost.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: true,
          watchPlan: makePlan('p15 library', 'p15 library release'),
        },
        {
          opId: 'p15b-orphan',
          topicKey: 'topic:p15-orphan',
          title: 'p15 orphan',
          anchor: 'Orphan post mention',
          entityKind: 'topic',
          entityId: 'p15 orphan',
          publicSearchQuery: 'p15 orphan release',
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [mOrphanPost.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: true,
          watchPlan: makePlan('p15 orphan', 'p15 orphan release'),
        },
      ],
      memoryEdits: [],
      resolutions: [],
      now: baseNow,
      redact,
    })
    expect(dream.watchesCreated).toBe(0)
    expect(ambientWatches(db, baseNow)).toHaveLength(0)
  })

  it('P1-7: winning memory promotion opId promotes live linked obs even when earlier entry is cross-bucket user exact_content duplicate', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 2 * dayMs)
    const m1 = addHumanTurn(db, sessionId, 'Prefers dark theme and migrating DB to DuckDB', baseNow - dayMs)
    const m2 = addHumanTurn(db, sessionId, 'Confirmed DuckDB migration underway', baseNow - hourMs)

    // Seed existing user-bucket memory item so cross-user-first hits duplicate(exact_content, resultingBucket='user')!
    commitMemoryEdits(db, [{
      op: 'add', bucket: 'user', category: 'preference', content: 'Prefers concise DuckDB benchmarks', sourceMessageIds: [m1.id],
    }], { snapshotRevision: memoryRevision(db), now: baseNow - dayMs, author: { kind: 'router' }, redact })

    const obsId = randomUUID()
    db.prepare(`
      INSERT INTO memory_observations (
        id, origin, kind, bucket, draft_fact, scope_note, source_message_ids_json,
        session_ids_json, episode_keys_json, session_id, status, promoted_item_id,
        guard_checked_forget_revision, created_at_ms, updated_at_ms, expires_at_ms
      ) VALUES (?, 'chat_radar', 'ongoing_fact', 'memory', 'Considering DuckDB migration', NULL, ?, ?, ?, ?, 'provisional', NULL, 0, ?, ?, ?)
    `).run(obsId, JSON.stringify([m1.id]), JSON.stringify([sessionId]), JSON.stringify([`${sessionId}:2026-12-17:0`]), sessionId, baseNow - dayMs, baseNow - dayMs, baseNow + 10 * dayMs)

    const candId = randomUUID()
    db.prepare(`
      INSERT INTO chat_interest_candidates (
        id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
        evidence_message_ids_json, episode_keys_json, merged_topic_hashes_json, linked_observation_id,
        first_evidence_at_ms, last_evidence_at_ms, expires_at_ms, guard_checked_forget_revision, status, updated_at_ms
      ) VALUES (?, 'topic:p17-cross', 'P17 Cross', 'Anchor', 'topic', NULL, NULL, ?, ?, '[]', ?, ?, ?, ?, 0, 'active', ?)
    `).run(candId, JSON.stringify([m1.id]), JSON.stringify([`${sessionId}:2026-12-17:0`]), obsId, baseNow - dayMs, baseNow - dayMs, baseNow + 10 * dayMs, baseNow - dayMs)

    const res = commitChatRadarDream(db, snapshotFor(db, baseNow), {
      candidates: [
        {
          opId: 'cross-user-first',
          topicKey: 'topic:p17-cross',
          title: 'P17 Cross',
          anchor: 'User bucket entry first',
          entityKind: 'topic',
          entityId: null,
          publicSearchQuery: null,
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [m1.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: false,
          memoryEdit: { op: 'add', bucket: 'user', category: 'preference', content: 'Prefers concise DuckDB benchmarks', sourceMessageIds: [m1.id] },
        },
        {
          opId: 'winning-memory-second',
          topicKey: 'topic:p17-cross',
          title: 'P17 Cross',
          anchor: 'Memory bucket entry second',
          entityKind: 'topic',
          entityId: null,
          publicSearchQuery: null,
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [m2.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: false,
          expectedLinkedObservation: {
            id: obsId,
            draftFact: 'Considering DuckDB migration',
            scopeNote: null,
            updatedAtMs: baseNow - dayMs,
          },
          memoryEdit: { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Migrating analytics DB to DuckDB', sourceMessageIds: [m2.id] },
        },
      ],
      memoryEdits: [],
      resolutions: [],
      now: baseNow,
      redact,
    })

    expect(res.memoriesApplied).toBe(1) // cross-user-first hit exact_content duplicate; winning-memory-second applied!
    expect(db.prepare('SELECT status, promoted_item_id FROM memory_observations WHERE id = ?').get(obsId)).toMatchObject({
      status: 'promoted',
    })
    expect(db.prepare('SELECT linked_observation_id, status FROM chat_interest_candidates WHERE id = ?').get(candId)).toEqual({
      linked_observation_id: null,
      status: 'promoted_memory',
    })
  })
})
