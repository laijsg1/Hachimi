import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ambientWatches, createAmbientWatch } from '../src/db/ambient-watch.ts'
import { getAmbientGrant, readChatRadarDecisionRevision } from '../src/db/ambient.ts'
import {
  collectChatDreamCorpus,
  commitChatFastWatches,
  commitChatRadarDream,
  hasForgetSuppression,
  hasPendingChatForgetSweep,
  isCandidateTopicKeySuppressed,
  listVisibleChatCandidatesForDream,
  readLockedForgetRevision,
} from '../src/db/chat-dream-radar.ts'
import { hashChatTopicKey } from '../src/db/chat-dream-topic-hash.ts'
import { openDatabase } from '../src/db/database.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { memoryRevision, readMemory, recordHumanMemoryMessage } from '../src/db/memory-items.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { CHAT_AMBIENT_GRANT_ID } from '../src/db/migration-chat-dream-radar.ts'
import { readState } from '../src/db/runtime-state.ts'
import { insertTimelineMessage } from '../src/db/sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { MemoryGuardVerificationUnavailable } from '../src/memory-pipeline-telemetry.ts'
import type { MemoryPipelineEvent } from '../src/memory-pipeline-telemetry.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { planPublicSearch } from '../src/services/ambient-query.ts'
import { filterWatchPlansAgainstForgetGuards } from '../src/services/chat-dream-forget-sweep.ts'
import { chatDreamCandidateUpsertSchema, chatFastExtractSchema } from '../src/services/chat-dream-prompts.ts'
import { runChatFastReview, runChatRadarDream } from '../src/services/chat-dream-radar.ts'
import { createMemoryCoordinator } from '../src/services/memory-coordinator.ts'

const now = Date.parse('2026-12-18T12:00:00Z')
const hourMs = 3_600_000
const dayMs = 86_400_000

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
})

function tempDir(prefix: string) {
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

function insertCandidateRow(
  db: ReturnType<typeof openDatabase>,
  params: {
    id?: string
    topicKey: string
    status?: 'active' | 'promoted_memory' | 'promoted_watch' | 'suppressed' | 'expired'
    evidenceMessageIds?: string[]
    episodeKeys?: string[]
    expiresAtMs?: number
    updatedAtMs?: number
    guardCheckedForgetRevision?: number
  },
) {
  const id = params.id ?? randomUUID()
  const updatedAtMs = params.updatedAtMs ?? now - hourMs
  db.prepare(`
    INSERT INTO chat_interest_candidates (
      id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
      evidence_message_ids_json, episode_keys_json, merged_topic_hashes_json,
      first_evidence_at_ms, last_evidence_at_ms, expires_at_ms,
      guard_checked_forget_revision, status, updated_at_ms
    ) VALUES (?, ?, ?, ?, 'topic', NULL, NULL, ?, ?, '[]', ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    params.topicKey,
    `Title ${params.topicKey}`,
    `Anchor ${params.topicKey}`,
    JSON.stringify(params.evidenceMessageIds ?? []),
    JSON.stringify(params.episodeKeys ?? ['ep-0']),
    updatedAtMs,
    updatedAtMs,
    params.expiresAtMs ?? now + 10 * dayMs,
    params.guardCheckedForgetRevision ?? 0,
    params.status ?? 'active',
    updatedAtMs,
  )
  return id
}

describe('Chat Dream Radar Track 2a Wave 2B Reconciliation & Pre-Write Verification', () => {
  it('merges cross-language candidate via mergeIntoCandidateId, preserves original topic_key, stores alias hashes, and blocks both slugs after locked-vault forget', async () => {
    const dir = tempDir('hch-merge-cand-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - 3 * dayMs)

    const m1 = addHumanTurn(db, sessionId, 'Looking into wasm sandbox isolation', now - 2 * dayMs)
    await runChatRadarDream(db, {
      vault,
      now: () => now - 2 * dayMs + hourMs,
      shutdown: new AbortController().signal,
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'topic:wasm-sandbox-isolation',
              title: 'Wasm Sandbox Isolation',
              anchor: 'Track wasm sandbox runtime progress',
              entityKind: 'topic',
              entityId: 'wasm sandbox',
              publicSearchQuery: 'wasm sandbox isolation',
              basis: 'independent_recurring_interest',
              shouldSaveInterestMemory: true,
              memoryFact: 'Investigating Wasm sandbox isolation patterns',
              memoryCategory: 'ongoing_fact',
              shouldTrackPublicWatch: false,
              evidenceMessageIds: [m1.id],
            }],
            resolutions: [],
          })
        },
      },
    })

    const afterFirst = db.prepare('SELECT id, topic_key, status FROM chat_interest_candidates WHERE topic_key = ?')
      .get('topic:wasm-sandbox-isolation') as { id: string; topic_key: string; status: string }
    expect(afterFirst.status).toBe('promoted_memory')

    // Second episode in Chinese merges into promoted_memory candidate via stable candidateId
    const m2 = addHumanTurn(db, sessionId, '继续跟进 WebAssembly 沙箱隔离方案', now - 10 * 60_000)
    await runChatRadarDream(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt) {
          const input = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1)) as {
            activeCandidates: Array<{ candidateId: string; topicKey: string; status: string }>
            activeMemory: Array<{ handle: string; bucket: string; content: string }>
          }
          expect(input.activeCandidates).toEqual([
            expect.objectContaining({
              candidateId: afterFirst.id,
              topicKey: 'topic:wasm-sandbox-isolation',
              status: 'promoted_memory',
            }),
          ])
          expect(input.activeMemory).toHaveLength(1)
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'topic:wasm-沙箱隔离',
              mergeIntoCandidateId: afterFirst.id,
              title: 'Wasm 沙箱隔离追踪',
              anchor: 'Alert on new wasm sandbox isolation runtime updates',
              entityKind: 'topic',
              entityId: 'wasm sandbox',
              publicSearchQuery: 'wasm sandbox isolation',
              basis: 'independent_recurring_interest',
              shouldSaveInterestMemory: true,
              memoryOp: 'reinforce',
              memoryTargets: [input.activeMemory[0]!.handle],
              shouldTrackPublicWatch: true,
              evidenceMessageIds: [m2.id],
            }],
            resolutions: [],
          })
        },
      },
    })

    const mergedRows = db.prepare('SELECT * FROM chat_interest_candidates').all() as Array<{
      id: string; topic_key: string; merged_topic_hashes_json: string; evidence_message_ids_json: string; episode_keys_json: string; status: string
    }>
    expect(mergedRows).toHaveLength(1)
    expect(mergedRows[0]!.id).toBe(afterFirst.id)
    expect(mergedRows[0]!.topic_key).toBe('topic:wasm-sandbox-isolation')
    expect(JSON.parse(mergedRows[0]!.merged_topic_hashes_json)).toEqual([hashChatTopicKey('topic:wasm-沙箱隔离')])
    expect(JSON.parse(mergedRows[0]!.evidence_message_ids_json)).toEqual([m1.id, m2.id])
    expect(JSON.parse(mergedRows[0]!.episode_keys_json)).toHaveLength(2)
    expect(mergedRows[0]!.status).toBe('promoted_watch')

    // Forget under locked Vault -> blocks BOTH original slug and merged Chinese alias slug
    const memItem = readMemory(db).items[0]!
    forgetMemoryItem(db, memItem.id, now + 1000, { skipTextGuard: true })
    expect(isCandidateTopicKeySuppressed(db, 'topic:wasm-sandbox-isolation')).toBe(true)
    expect(isCandidateTopicKeySuppressed(db, 'topic:wasm-沙箱隔离')).toBe(true)
    expect(hasForgetSuppression(db, 'topic:wasm-sandbox-isolation')).toBe(true)
    expect(hasForgetSuppression(db, 'topic:wasm-沙箱隔离')).toBe(true)

    // Fast Radar must also reject both slugs
    const mRetry = addHumanTurn(db, sessionId, '再看看 wasm-沙箱隔离', now + 2000, { reviewed: false })
    await runChatFastReview(db, {
      job: { id: 9, session_id: sessionId, from_seq: m2.seq, to_seq: mRetry.seq, trigger_reason: 'idle', lease_token: 1, invalid_replies: 0 },
      messages: [{ id: mRetry.id, seq: mRetry.seq, text: mRetry.text, reply: '', suppressed: 0, replyBytes: 0, createdAtMs: now + 2000 }],
      memory: readMemory(db),
      events: [],
      thread: undefined,
      forgetRevision: Number(readState(db, 'memory_revision') ?? 1),
      backlog: false,
    }, {
      vault,
      now: () => now + 3000,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) return '{"decision":"extract"}'
          return JSON.stringify({
            watches: [{
              topicKey: 'topic:wasm-沙箱隔离',
              title: 'Benign Retry Title',
              anchor: 'Retry anchor',
              entityKind: 'topic',
              publicSearchQuery: 'unrelated benign query',
              basis: 'explicit_tracking_request',
              evidenceMessageIds: [mRetry.id],
            }],
            resolutions: [],
          })
        },
      },
    })
    expect(ambientWatches(db, now + 3000)).toEqual([])
  })

  it('Stage 3 P0 #5: rejects stale/expired/suppressed/out-of-top24/watch-erased mergeIntoCandidateId with zero fallback to topicKey, and blocks leaked invalid mergeIntoWatchId', async () => {
    const dir = tempDir('hch-p0-5-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - 3 * dayMs)
    const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    const mClean = addHumanTurn(db, sessionId, 'Check stale candidate merges', now - hourMs)
    const mErasedWatch = addHumanTurn(db, sessionId, 'Old watch evidence turn', now - 2 * hourMs)

    const erasedWatch = createAmbientWatch(db, grant, {
      title: 'To Be Forgotten',
      ...planPublicSearch('topic', 'erased topic query')!,
    }, now - 2 * hourMs).watch!
    db.prepare('UPDATE watch_items SET source_object_id = ?, forgotten_at_ms = ? WHERE id = ?')
      .run(`chat_msg:${mErasedWatch.id}`, now - hourMs, erasedWatch.id)

    const suppressedId = insertCandidateRow(db, { topicKey: 'topic:suppressed-cand', status: 'suppressed', updatedAtMs: now - 5000 })
    const expiredId = insertCandidateRow(db, { topicKey: 'topic:expired-cand', status: 'active', expiresAtMs: now - 1, updatedAtMs: now - 5000 })
    const watchErasedCandId = insertCandidateRow(db, {
      topicKey: 'topic:watch-erased-cand',
      status: 'active',
      evidenceMessageIds: [mErasedWatch.id],
      updatedAtMs: now - 5000,
    })
    const concurrentId = insertCandidateRow(db, { topicKey: 'topic:concurrent-cand', status: 'active', updatedAtMs: now - 5000 })
    const offTop24Id = insertCandidateRow(db, { topicKey: 'topic:off-top24-cand', status: 'active', updatedAtMs: now - 100_000 })
    // Seed 23 newer active candidates so concurrentId is #24 (visible) and offTop24Id is #25 (outside top-24)
    for (let i = 0; i < 23; i++) {
      insertCandidateRow(db, { topicKey: `topic:newer-${i}`, status: 'active', updatedAtMs: now - 1000 + i })
    }

    const visible = listVisibleChatCandidatesForDream(db, now)
    expect(visible.some((c) => c.id === offTop24Id)).toBe(false)
    expect(visible.some((c) => c.id === concurrentId)).toBe(true)
    const visibleSnapshot = new Map(visible.map((c) => [c.id, { updatedAtMs: c.updatedAtMs, topicKey: c.topicKey, status: c.status }]))

    // Simulate concurrent modification on concurrentId AFTER snapshot was captured
    db.prepare('UPDATE chat_interest_candidates SET updated_at_ms = ? WHERE id = ?').run(now - 123, concurrentId)

    const corpus = collectChatDreamCorpus(db, now)
    const res = commitChatRadarDream(db, {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
      memoryRevision: memoryRevision(db),
      groups: corpus,
      visibleCandidateSnapshot: visibleSnapshot,
    }, {
      candidates: [
        suppressedId,
        expiredId,
        watchErasedCandId,
        concurrentId,
        offTop24Id,
        'missing-cand-id',
      ].map((cid, idx) => ({
        topicKey: `topic:fresh-fallback-slug-${idx}`, // MUST NOT fall back to creating a new row!
        mergeIntoCandidateId: cid,
        title: `Attempt ${idx}`,
        anchor: `Anchor ${idx}`,
        entityKind: 'topic',
        entityId: `attempt-${idx}`,
        publicSearchQuery: `attempt ${idx}`,
        basis: 'explicit_tracking_request',
        evidenceMessageIds: [mClean.id],
        shouldSaveInterestMemory: true,
        shouldTrackPublicWatch: true,
        watchPlan: { ...planPublicSearch('topic', `attempt ${idx}`)!, kind: 'unanswered_question', title: `Attempt ${idx}`, userContextAnchor: `Anchor ${idx}` },
        memoryEdit: { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: `Should not write ${idx}`, sourceMessageIds: [mClean.id] },
      })),
      memoryEdits: [],
      resolutions: [],
      now,
      redact: (t) => t,
    })

    expect(res.status).toBe('committed')
    expect(res.candidatesUpserted).toBe(0)
    expect(res.memoriesApplied).toBe(0)
    expect(res.watchesCreated).toBe(0)
    expect(readMemory(db).items).toEqual([])
    expect(ambientWatches(db, now)).toEqual([])
    for (let idx = 0; idx < 6; idx++) {
      expect(db.prepare('SELECT 1 FROM chat_interest_candidates WHERE topic_key = ?').get(`topic:fresh-fallback-slug-${idx}`)).toBeUndefined()
    }

    // Critical bug fix at services/chat-dream-radar.ts:492: invalid mergeIntoWatchId cleared by plan validation MUST NOT qualify existing_watch_reinforcement!
    const mInvalidWatchMerge = addHumanTurn(db, sessionId, 'Discuss react server components', now + 1000)
    const events: MemoryPipelineEvent[] = []
    await runChatRadarDream(db, {
      vault,
      now: () => now + 2000,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => events.push(e),
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'topic:invalid-watch-merge',
              title: 'React Server Components',
              anchor: 'Track RSC updates',
              entityKind: 'topic',
              entityId: 'react server components',
              publicSearchQuery: 'react server components',
              basis: 'existing_watch_reinforcement',
              mergeIntoWatchId: 'nonexistent-watch-id',
              shouldSaveInterestMemory: true,
              memoryFact: 'Should not save because invalid mergeIntoWatchId does not qualify watch',
              memoryCategory: 'ongoing_fact',
              shouldTrackPublicWatch: true,
              evidenceMessageIds: [mInvalidWatchMerge.id],
            }],
            resolutions: [],
          })
        },
      },
    })
    expect(ambientWatches(db, now + 2000)).toEqual([])
    expect(readMemory(db).items).toEqual([])
    expect(events.at(-1)?.observationsProposed).toBe(1)
    expect(events.at(-1)?.drops).toEqual({
      watch_basis_unqualified: 1,
    })
    const linkedCand = db.prepare('SELECT linked_observation_id FROM chat_interest_candidates WHERE topic_key = ?')
      .get('topic:invalid-watch-merge') as { linked_observation_id: string | null } | undefined
    expect(linkedCand?.linked_observation_id).toBeTruthy()
  })

  it('Stage 3 P0 #2: rejects invalid memoryOp/memoryTargets without downgrading to add, and rejects Fast Radar mergeIntoCandidateId', async () => {
    const dir = tempDir('hch-p0-2-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - dayMs)

    const m1 = addHumanTurn(db, sessionId, 'Prefer concise outputs and track rust', now - 2 * hourMs)
    const events: MemoryPipelineEvent[] = []
    await runChatRadarDream(db, {
      vault,
      now: () => now - hourMs,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => events.push(e),
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [
              {
                topicKey: 'topic:bad-op-null',
                title: 'Bad Op Null',
                anchor: 'Anchor',
                entityKind: null,
                entityId: null,
                publicSearchQuery: null,
                basis: 'independent_recurring_interest',
                shouldSaveInterestMemory: true,
                memoryOp: null,
                memoryFact: 'Must not downgrade null op to add',
                memoryCategory: 'preference',
                shouldTrackPublicWatch: false,
                evidenceMessageIds: [m1.id],
              },
              {
                topicKey: 'topic:bad-op-qualify',
                title: 'Bad Op Qualify',
                anchor: 'Anchor',
                entityKind: null,
                entityId: null,
                publicSearchQuery: null,
                basis: 'independent_recurring_interest',
                shouldSaveInterestMemory: true,
                memoryOp: 'qualify',
                memoryFact: 'Must not downgrade qualify op to add',
                memoryCategory: 'preference',
                shouldTrackPublicWatch: false,
                evidenceMessageIds: [m1.id],
              },
              {
                topicKey: 'topic:bad-targets',
                title: 'Bad Targets',
                anchor: 'Anchor',
                entityKind: null,
                entityId: null,
                publicSearchQuery: null,
                basis: 'independent_recurring_interest',
                shouldSaveInterestMemory: true,
                memoryOp: 'replace',
                memoryTargets: [],
                memoryFact: 'Must not downgrade empty targets',
                memoryCategory: 'preference',
                shouldTrackPublicWatch: false,
                evidenceMessageIds: [m1.id],
              },
            ],
            resolutions: [],
          })
        },
      },
    })
    expect(readMemory(db).items).toEqual([])
    expect(events.at(-1)?.drops).toMatchObject({
      memory_write_invalid_content_or_category: 2,
      memory_write_invalid_or_stale_target: 1,
    })

    // Fast Radar must reject any watch carrying mergeIntoCandidateId
    const mFast = addHumanTurn(db, sessionId, 'Track tokio-rs/tokio', now - 10 * 60_000, { reviewed: false })
    const fastEvents: MemoryPipelineEvent[] = []
    await runChatFastReview(db, {
      job: { id: 10, session_id: sessionId, from_seq: m1.seq, to_seq: mFast.seq, trigger_reason: 'idle', lease_token: 1, invalid_replies: 0 },
      messages: [{ id: mFast.id, seq: mFast.seq, text: mFast.text, reply: '', suppressed: 0, replyBytes: 0, createdAtMs: now - 10 * 60_000 }],
      memory: readMemory(db),
      events: [],
      thread: undefined,
      forgetRevision: 0,
      backlog: false,
    }, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => fastEvents.push(e),
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) return '{"decision":"extract"}'
          return JSON.stringify({
            watches: [{
              topicKey: 'repo:tokio-rs/tokio',
              title: 'tokio-rs/tokio',
              anchor: 'Track tokio',
              entityKind: 'repo',
              publicSearchQuery: 'tokio-rs/tokio',
              basis: 'explicit_tracking_request',
              evidenceMessageIds: [mFast.id],
              mergeIntoCandidateId: 'cand-unsupported-on-fast',
            }],
            resolutions: [],
          })
        },
      },
    })
    expect(ambientWatches(db, now)).toEqual([])
    expect(fastEvents.at(-1)?.drops).toMatchObject({ candidate_invalid_or_empty: 1 })
  })

  it('reconciles replace & reinforce via activeMemory handles, enforces memoryEligible across all ops, rejects contaminated rawSourceMessageIds, and maps MemoryGuardVerificationUnavailable', async () => {
    const dir = tempDir('hch-reconcile-ops-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - 4 * dayMs)

    const mPref1 = addHumanTurn(db, sessionId, 'Use TypeScript in examples', now - 3 * dayMs)
    const mOngoing1 = addHumanTurn(db, sessionId, 'Evaluating vector DBs for local search', now - 3 * dayMs + 1000)
    const mForgotten = addHumanTurn(db, sessionId, 'Secret project phoenix notes', now - 3 * dayMs + 2000)

    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'preference', content: 'Prefer TypeScript code examples', sourceMessageIds: [mPref1.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Evaluating vector DBs for local search', sourceMessageIds: [mOngoing1.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Secret project phoenix', sourceMessageIds: [mForgotten.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 2 * dayMs, redact: (t) => t, author: { kind: 'dream' } })

    const itemsBefore = readMemory(db).items
    const prefHandle = itemsBefore.find((i) => i.category === 'preference')!.handle!
    const ongoingHandle = itemsBefore.find((i) => i.content.includes('vector DBs'))!.handle!
    const phoenixItem = itemsBefore.find((i) => i.content.includes('phoenix'))!
    forgetMemoryItem(db, phoenixItem.id, now - 2 * dayMs + 1000)

    const revBeforeReinforce = memoryRevision(db)
    const ongoingUpdatedBefore = Number(
      db.prepare('SELECT updated_at_ms FROM memory_items WHERE handle = ?').get(ongoingHandle)?.updated_at_ms,
    )

    // 1. Replace prefHandle, reinforce ongoingHandle, and block unqualified replace/reinforce & contaminated rawSourceMessageIds
    const mPref2 = addHumanTurn(db, sessionId, 'Use strict TypeScript with Zod schemas', now - hourMs)
    const mOngoing2 = addHumanTurn(db, sessionId, 'Still testing sqlite-vec for local search', now - hourMs + 1000)
    const mContamClean = addHumanTurn(db, sessionId, 'Check Bun runtime compatibility', now - hourMs + 2000)

    const events: MemoryPipelineEvent[] = []
    await runChatRadarDream(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => events.push(e),
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('You are a backend memory unlearning safety verifier')) {
            const p = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { candidates: Array<{ index: number }> }
            return JSON.stringify({ results: p.candidates.map((c) => ({ index: c.index, matchedGuardIds: [] })) })
          }
          if (prompt.startsWith('CHAT_FORGET_SWEEP')) {
            return JSON.stringify({ matchedWatchIds: [], matchedCandidateIds: [], matchedExchangeIds: [] })
          }
          return JSON.stringify({
            candidateUpserts: [
              {
                topicKey: 'pref:typescript-strict',
                title: 'TypeScript Strict Preference',
                anchor: 'Preference',
                entityKind: null,
                entityId: null,
                publicSearchQuery: null,
                basis: 'independent_recurring_interest',
                shouldSaveInterestMemory: true,
                memoryOp: 'replace',
                memoryTargets: [prefHandle],
                memoryFact: 'Prefer strict TypeScript with Zod schemas',
                memoryBucket: 'user',
                memoryCategory: 'preference',
                shouldTrackPublicWatch: false,
                evidenceMessageIds: [mPref2.id],
              },
              {
                topicKey: 'mem:vector-db-eval',
                title: 'Vector DB Evaluation',
                anchor: 'Ongoing evaluation',
                entityKind: null,
                entityId: null,
                publicSearchQuery: null,
                basis: 'independent_recurring_interest',
                shouldSaveInterestMemory: true,
                memoryOp: 'reinforce',
                memoryTargets: [ongoingHandle],
                shouldTrackPublicWatch: false,
                evidenceMessageIds: [mOngoing2.id],
              },
              {
                // Unqualified watch intent MUST block replace on ongoing_fact too (Stage 3 P0 #5)
                topicKey: 'topic:unqualified-replace-ongoing',
                title: 'Unqualified Replace Ongoing',
                anchor: 'Track ongoing release',
                entityKind: 'topic',
                entityId: 'unqualified ongoing',
                publicSearchQuery: 'unqualified ongoing',
                basis: 'independent_recurring_interest',
                shouldSaveInterestMemory: true,
                memoryOp: 'replace',
                memoryTargets: [ongoingHandle],
                memoryFact: 'Should be gated by memoryEligible',
                shouldTrackPublicWatch: true,
                evidenceMessageIds: [mOngoing2.id],
              },
              {
                // Contaminated rawSourceMessageIds (outside current window) MUST reject the entire edit/candidate (Stage 3 P0 #1)
                topicKey: 'topic:contaminated-raw-id',
                title: 'Bun Runtime',
                anchor: 'Track Bun',
                entityKind: null,
                entityId: null,
                publicSearchQuery: null,
                basis: 'independent_recurring_interest',
                shouldSaveInterestMemory: true,
                memoryOp: 'add',
                memoryFact: 'Testing Bun runtime',
                memoryCategory: 'ongoing_fact',
                shouldTrackPublicWatch: false,
                evidenceMessageIds: [mContamClean.id, mForgotten.id],
              },
            ],
            resolutions: [],
          })
        },
      },
    })

    const memAfter = readMemory(db)
    expect(memAfter.items.find((i) => i.category === 'preference')?.content).toBe('Prefer strict TypeScript with Zod schemas')
    expect(memAfter.items.some((i) => i.content.includes('Bun runtime'))).toBe(false)
    expect(memAfter.items.some((i) => i.content.includes('gated by memoryEligible'))).toBe(false)

    // Replace bumped revision by +1 (NOT +2, because reinforce does NOT bump revision or updated_at_ms!)
    expect(memAfter.revision).toBe(revBeforeReinforce + 1)
    const ongoingRowAfter = db.prepare('SELECT id, updated_at_ms FROM memory_items WHERE handle = ?')
      .get(ongoingHandle) as { id: string; updated_at_ms: number }
    expect(ongoingRowAfter.updated_at_ms).toBe(ongoingUpdatedBefore)
    const linkedSources = db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ?').all(ongoingRowAfter.id) as Array<{ message_id: string }>
    expect(linkedSources.map((s) => s.message_id)).toContain(mOngoing2.id)

    const committedEv = events.find((e) => e.stage === 'chat_radar_dream' && e.outcome === 'committed')!
    expect(committedEv.memoriesApplied).toBe(1)
    expect(committedEv.memoriesReinforced).toBe(1)
    expect(committedEv.radarReconciledOps).toBe(2)
    expect(committedEv.drops).toMatchObject({
      memory_ineligible_unqualified_watch: 1,
      candidate_forget_suppressed: 1,
    })

    // 2. Also verify MemoryGuardVerificationUnavailable from filterGuardedEdits maps cleanly to verification_unavailable
    const filterFail = await filterWatchPlansAgainstForgetGuards(db, {
      vault,
      now: () => now + 1000,
      shutdown: new AbortController().signal,
      channel: {
        async infer() {
          throw new MemoryGuardVerificationUnavailable('guard_invalid_reply', 'bad_guard_json')
        },
      },
    }, [], [{
      key: 'op:0',
      edit: { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Check guard failure mapping', sourceMessageIds: [mOngoing2.id] },
    }], memAfter.revision)
    expect(filterFail.status).toBe('verification_unavailable')
    if (filterFail.status === 'verification_unavailable') {
      expect(filterFail.reason).toBe('invalid_reply')
    }

    // 3. Fast Radar must reject watches with contaminated out-of-window raw evidenceMessageIds OR erased mergeIntoWatchId
    const erasedWatch = createAmbientWatch(db, getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!, {
      title: 'Erased Fast Target',
      ...planPublicSearch('repo', 'astral-sh/uv')!,
    }, now - 2 * hourMs).watch!
    db.prepare('UPDATE watch_items SET forgotten_at_ms = ? WHERE id = ?').run(now - hourMs, erasedWatch.id)

    const mFastClean = addHumanTurn(db, sessionId, 'Track astral-sh/ruff and oven-sh/bun', now + 2000, { reviewed: false })
    const fastContamEvents: MemoryPipelineEvent[] = []
    await runChatFastReview(db, {
      job: { id: 11, session_id: sessionId, from_seq: mContamClean.seq, to_seq: mFastClean.seq, trigger_reason: 'idle', lease_token: 1, invalid_replies: 0 },
      messages: [{ id: mFastClean.id, seq: mFastClean.seq, text: mFastClean.text, reply: '', suppressed: 0, replyBytes: 0, createdAtMs: now + 2000 }],
      memory: readMemory(db),
      events: [],
      thread: undefined,
      forgetRevision: memAfter.revision,
      backlog: false,
    }, {
      vault,
      now: () => now + 3000,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => fastContamEvents.push(e),
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) return '{"decision":"extract"}'
          return JSON.stringify({
            watches: [
              {
                topicKey: 'repo:oven-sh/bun',
                title: 'oven-sh/bun',
                anchor: 'Track bun',
                entityKind: 'repo',
                publicSearchQuery: 'oven-sh/bun',
                basis: 'explicit_tracking_request',
                evidenceMessageIds: [mFastClean.id, mForgotten.id],
              },
              {
                topicKey: 'repo:astral-sh/ruff',
                title: 'astral-sh/ruff',
                anchor: 'Track ruff',
                entityKind: 'repo',
                publicSearchQuery: 'astral-sh/ruff',
                basis: 'explicit_tracking_request',
                mergeIntoWatchId: erasedWatch.id,
                evidenceMessageIds: [mFastClean.id],
              },
            ],
            resolutions: [],
          })
        },
      },
    })
    expect(ambientWatches(db, now + 3000)).toEqual([])
    expect(fastContamEvents.at(-1)?.drops).toMatchObject({
      watch_forget_or_dismiss_suppressed: 2,
    })
  })

  it('Stage 5 P0 #1: locked-vault first forget quarantines historical rows and recovers cleanly across consecutive tickIdle() runs after unlock', async () => {
    const dir = tempDir('hch-s5-p0-1-')
    using db = openDatabase(':memory:')
    const readyVault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - 3 * dayMs)
    const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    // Historical candidate and watch created BEFORE locked forget (guard_checked_forget_revision = 0)
    const histMsg = addHumanTurn(db, sessionId, 'Historical topic before locked forget', now - 2 * dayMs)
    const histCandId = insertCandidateRow(db, {
      topicKey: 'topic:historical-quarantined',
      status: 'active',
      evidenceMessageIds: [histMsg.id],
      guardCheckedForgetRevision: 0,
      updatedAtMs: now - 2 * dayMs,
    })
    const histWatch = createAmbientWatch(db, grant, {
      title: 'Historical Watch',
      ...planPublicSearch('topic', 'historical watch topic')!,
    }, now - 2 * dayMs).watch!

    // Forget while Vault is locked -> skipTextGuard: true (0 guards in DB, lockedForgetRevision > 0)
    const secretTurn = addHumanTurn(db, sessionId, 'Secret locked item', now - hourMs)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Secret locked item', sourceMessageIds: [secretTurn.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 30 * 60_000, redact: (t) => t, author: { kind: 'dream' } })
    const secretId = readMemory(db).items[0]!.id
    forgetMemoryItem(db, secretId, now - 20 * 60_000, { skipTextGuard: true })

    expect(readLockedForgetRevision(db)).toBeGreaterThan(0)
    expect(hasPendingChatForgetSweep(db)).toBe(false)

    // Unlock Vault and add fresh unreviewed work (> 600_000 ms idle so Reviewer claims & advances watermark); two consecutive tickIdle() runs must recover cleanly!
    const freshTurn = addHumanTurn(db, sessionId, 'Please remember I prefer dark themes', now - 15 * 60_000, { reviewed: false })
    const coordEvents: MemoryPipelineEvent[] = []
    const coordinator = createMemoryCoordinator(db, {
      vault: readyVault,
      now: () => now,
      shutdown: new AbortController().signal,
      isIdle: () => true,
      publish: () => {},
      memoryPipelineObserver: (e) => coordEvents.push(e),
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('CHAT_RADAR_DREAM')) {
            return JSON.stringify({ candidateUpserts: [], resolutions: [] })
          }
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) {
            return '{"decision":"skip"}'
          }
          if (prompt.startsWith('Triage this window of authenticated human messages')) {
            return '{"decision":"distill"}'
          }
          if (prompt.includes('MEMORY_REVIEW') || prompt.includes('operations')) {
            return JSON.stringify({ operations: [] })
          }
          return JSON.stringify({ operations: [] })
        },
      },
    })
    cleanups.push(() => { void coordinator.close() })

    const tick1 = await coordinator.tickIdle()
    expect(tick1.result.stopReason).toBe('done')
    const tick2 = await coordinator.tickIdle()
    expect(tick2.result.stopReason).toBe('done')
    expect(tick2.result.reviewed).toBe(0)
    expect(db.prepare('SELECT reviewed_through_seq FROM memory_review_watermarks WHERE session_id = ?').get(sessionId))
      .toEqual({ reviewed_through_seq: freshTurn.seq })
    expect(coordEvents.some((e) => e.stage === 'memory_review' && e.outcome === 'committed' && e.watermarksAdvanced === 1)).toBe(true)
    expect(freshTurn.seq).toBeGreaterThan(0)

    // Quarantined historical rows MUST keep guard_checked_forget_revision = 0 and stay isolated
    expect(db.prepare('SELECT guard_checked_forget_revision FROM chat_interest_candidates WHERE id = ?').get(histCandId))
      .toEqual({ guard_checked_forget_revision: 0 })
    expect(db.prepare('SELECT guard_checked_forget_revision FROM watch_items WHERE id = ?').get(histWatch.id))
      .toEqual({ guard_checked_forget_revision: 0 })
    expect(listVisibleChatCandidatesForDream(db, now)).toEqual([])
    expect(ambientWatches(db, now)).toEqual([])
  })

  it('Stage 5 P0 #4 & P0 #5: hashes 64-hex raw alias slugs, retains >8 stored evidence IDs for locked-vault forget cascade, and fixes P1 #1/#2/#3/#4', async () => {
    const dir = tempDir('hch-s5-p0-45-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - 5 * dayMs)
    const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    // P1 #1: schema accepts 180-char normalized topicKey
    const longSlug180 = 't'.repeat(180)
    expect(chatDreamCandidateUpsertSchema.parse({
      topicKey: longSlug180,
      title: 'Long slug',
      anchor: 'Anchor',
      entityKind: null,
      entityId: null,
      publicSearchQuery: null,
      basis: 'independent_recurring_interest',
      shouldSaveInterestMemory: false,
      shouldTrackPublicWatch: false,
      evidenceMessageIds: ['m1'],
    }).topicKey).toBe(longSlug180)
    expect(chatFastExtractSchema.parse({
      watches: [{
        topicKey: longSlug180,
        title: 'Long fast slug',
        anchor: 'Anchor',
        entityKind: 'topic',
        publicSearchQuery: 'long fast slug',
        basis: 'explicit_tracking_request',
        evidenceMessageIds: ['m1'],
      }],
      resolutions: [],
    }).watches[0]!.topicKey).toBe(longSlug180)

    // P0 #4 & P0 #5: seed candidate with message #1, then merge 8 more messages + a 64-hex raw alias slug
    const msgs = Array.from({ length: 9 }, (_, idx) =>
      addHumanTurn(db, sessionId, `Turn ${idx} discussing topic`, now - (10 - idx) * hourMs),
    )
    const rawHexAlias = 'a'.repeat(64)
    const candId = insertCandidateRow(db, {
      topicKey: 'topic:primary-nine-ev',
      status: 'active',
      evidenceMessageIds: [msgs[0]!.id],
      episodeKeys: [`${sessionId}:ep-0`],
      updatedAtMs: now - 10 * hourMs,
    })

    // Seed expired watch for P1 #2 (in-tx mergeIntoWatchId active check)
    const expiredWatch = createAmbientWatch(db, grant, {
      title: 'Expired Target Watch',
      ...planPublicSearch('topic', 'expired target watch')!,
    }, now - 5 * hourMs).watch!
    db.prepare('UPDATE watch_items SET expires_at_ms = ? WHERE id = ?').run(now - 1, expiredWatch.id)

    const visible = listVisibleChatCandidatesForDream(db, now)
    const visibleSnap = new Map(visible.map((c) => [c.id, { updatedAtMs: c.updatedAtMs, topicKey: c.topicKey, status: c.status }]))
    const corpus = collectChatDreamCorpus(db, now)
    const planForMulti = {
      ...planPublicSearch('topic', 'multi op topic')!,
      kind: 'unanswered_question' as const,
      title: 'Multi Op Topic',
      userContextAnchor: 'Track multi op',
    }

    const res = commitChatRadarDream(db, {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
      memoryRevision: memoryRevision(db),
      groups: corpus,
      visibleCandidateSnapshot: visibleSnap,
    }, {
      candidates: [
        // Op 0: merges messages 1..8 + 64-hex raw alias slug AND promotes to promoted_watch
        {
          opId: 'op:0',
          topicKey: rawHexAlias,
          mergeIntoCandidateId: candId,
          title: 'Primary Nine Ev',
          anchor: 'Track primary',
          entityKind: 'topic',
          entityId: 'primary nine ev',
          publicSearchQuery: 'primary nine ev',
          basis: 'explicit_tracking_request',
          evidenceMessageIds: msgs.slice(1).map((m) => m.id),
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: true,
          watchPlan: planForMulti,
        },
        // Op 1 (same batch, same candidateId): no watch/memory promotion -> P1 #3 MUST NOT downgrade promoted_watch back to active!
        {
          opId: 'op:1',
          topicKey: 'topic:primary-nine-ev',
          title: 'Primary Nine Ev Followup',
          anchor: 'Track primary followup',
          entityKind: null,
          entityId: null,
          publicSearchQuery: null,
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [msgs[8]!.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: false,
        },
        // Op 2: P1 #2 existing_watch_reinforcement pointing at EXPIRED watch -> MUST fail qualification & block ongoing_fact memory!
        {
          opId: 'op:2',
          topicKey: 'topic:expired-watch-reinforce',
          title: 'Expired Watch Reinforce',
          anchor: 'Should fail in-tx watch active check',
          entityKind: 'topic',
          entityId: 'expired target watch',
          publicSearchQuery: 'expired target watch',
          basis: 'existing_watch_reinforcement',
          evidenceMessageIds: [msgs[1]!.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: true,
          watchPlan: {
            ...planPublicSearch('topic', 'expired target watch')!,
            kind: 'unanswered_question',
            title: 'Expired Target Watch',
            userContextAnchor: 'Should fail',
            mergeIntoWatchId: expiredWatch.id,
          },
          memoryEdit: {
            op: 'add',
            bucket: 'memory',
            category: 'ongoing_fact',
            content: 'Should not persist via expired mergeIntoWatchId',
            sourceMessageIds: [msgs[1]!.id],
          },
        },
        // Op 3: missing mergeIntoCandidateId (rejected) -> excluded from P1 #4 candidatesUpserted
        {
          opId: 'op:3',
          topicKey: 'topic:rejected-missing-id',
          mergeIntoCandidateId: 'missing-id',
          title: 'Rejected',
          anchor: 'Rejected',
          entityKind: null,
          entityId: null,
          publicSearchQuery: null,
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [msgs[1]!.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: false,
        },
      ],
      memoryEdits: [],
      resolutions: [],
      now,
      redact: (t) => t,
    })

    expect(res.status).toBe('committed')
    expect(res.candidatesUpserted).toBe(3) // op:0, op:1, op:2 committed; op:3 rejected!
    expect(res.memoriesApplied).toBe(0) // op:2 ongoing_fact memory blocked by in-tx expired watch check!
    expect(readMemory(db).items).toEqual([])

    const candRow = db.prepare('SELECT topic_key, status, evidence_message_ids_json, merged_topic_hashes_json FROM chat_interest_candidates WHERE id = ?')
      .get(candId) as { topic_key: string; status: string; evidence_message_ids_json: string; merged_topic_hashes_json: string }
    expect(candRow.topic_key).toBe('topic:primary-nine-ev')
    expect(candRow.status).toBe('promoted_watch') // P1 #3: NOT downgraded by op:1!
    expect(JSON.parse(candRow.evidence_message_ids_json)).toHaveLength(9) // P0 #5: all 9 IDs preserved!
    expect(JSON.parse(candRow.merged_topic_hashes_json)).toEqual([hashChatTopicKey(rawHexAlias)]) // P0 #4: hashed, NOT raw hex!
    expect(JSON.parse(candRow.merged_topic_hashes_json)).not.toContain(rawHexAlias)

    // Locked-vault forget on message #1 (msgs[0]) MUST cascade & suppress candidate + both primary and 64-hex alias!
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Msg 0 secret', sourceMessageIds: [msgs[0]!.id] },
    ], { snapshotRevision: memoryRevision(db), now: now + 1000, redact: (t) => t, author: { kind: 'dream' } })
    const mem0 = readMemory(db).items[0]!
    forgetMemoryItem(db, mem0.id, now + 2000, { skipTextGuard: true })

    expect(db.prepare('SELECT status FROM chat_interest_candidates WHERE id = ?').get(candId)).toEqual({ status: 'suppressed' })
    expect(isCandidateTopicKeySuppressed(db, 'topic:primary-nine-ev')).toBe(true)
    expect(isCandidateTopicKeySuppressed(db, rawHexAlias)).toBe(true)
    expect(hasForgetSuppression(db, rawHexAlias)).toBe(true)
    void vault
  })
})
