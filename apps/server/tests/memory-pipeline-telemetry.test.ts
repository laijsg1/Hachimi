import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createAttemptTelemetryBuffer,
  createEmitOnce,
  type MemoryPipelineEvent,
  type RecallObservation,
} from '../src/observability-types.ts'
import { changeAmbientGrant, readChatRadarDecisionRevision } from '../src/db/ambient.ts'
import { commitChatRadarDream } from '../src/db/chat-dream-radar.ts'
import { openDatabase, readTransaction, transaction } from '../src/db/database.ts'
import { readEvaluationChatDreamStateFromDb } from '../src/db/eval-readback-chat-dream.ts'
import { readEvaluationMemoryProvenance } from '../src/db/eval-readback-memory-provenance.ts'
import { importConversationHistoryInDb } from '../src/db/conversation-import.ts'
import { claimDream, commitDream } from '../src/db/memory-dream.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { importLegacyMemory, readMemory, recordHumanMemoryMessage } from '../src/db/memory-items.ts'
import { claimReview } from '../src/db/memory-review.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { CHAT_AMBIENT_GRANT_ID } from '../src/db/migration-chat-dream-radar.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readTaskContext } from '../src/db/primary-read.ts'
import { claimTask, completeTask } from '../src/db/primary-tasks.ts'
import { insertTimelineMessage } from '../src/db/sessions.ts'
import { createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { dispatchRecall } from '../src/services/broker-recall.ts'
import { sweepForgottenChatRadar } from '../src/services/chat-dream-forget-sweep.ts'
import { runChatFastReview, runChatRadarDream } from '../src/services/chat-dream-radar.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createMcpBroker } from '../src/services/mcp-broker.ts'
import { createMemoryCoordinator } from '../src/services/memory-coordinator.ts'
import { reviewWindow } from '../src/services/memory-reviewer.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { routerDigest } from '../src/services/router-projection.ts'
import { createRouterTools } from '../src/services/router-tools.ts'

const baseNow = Date.parse('2026-12-18T12:00:00Z')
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
  writeFileSync(
    keysPath,
    JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
    { mode: 0o600 },
  )
  return createVaultStore(dir, keysPath)
}

function addHumanTurn(
  db: ReturnType<typeof openDatabase>,
  sessionId: string,
  text: string,
  createdAtMs: number,
  options?: { assistant?: string; reviewed?: boolean },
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
  if (options?.assistant) {
    insertTimelineMessage(db, {
      id: randomUUID(),
      sessionId,
      role: 'assistant',
      text: options.assistant,
      turnId,
      localId: null,
      attachments: [],
      createdAtMs: createdAtMs + 1000,
    })
  }
  if (options?.reviewed !== false) {
    const maxSeq = Number(
      db.prepare('SELECT max(seq) AS seq FROM messages WHERE session_id = ?').get(sessionId)?.seq ?? msg.seq,
    )
    db.prepare(
      'UPDATE memory_review_watermarks SET reviewed_through_seq = max(reviewed_through_seq, ?) WHERE session_id = ?',
    ).run(maxSeq, sessionId)
  }
  return msg
}

function seedInferredChatWatches(
  db: ReturnType<typeof openDatabase>,
  count: number,
  startMs: number,
) {
  for (let i = 0; i < count; i++) {
    const watchId = randomUUID()
    const ts = startMs + i * 60_000
    db.prepare(`
      INSERT INTO watch_items (
        id, source_grant_id, source_object_id, source_object_version, grant_generation,
        kind, title, user_context_anchor, entity_kind, entity_id, query_template,
        resolved_public_query, public_search_query, approval_status, check_interval_ms,
        next_check_at_ms, status, expires_at_ms, created_at_ms, updated_at_ms,
        last_evidence_at_ms, origin, guard_checked_forget_revision
      ) VALUES (?, ?, ?, '1', 1, 'unanswered_question', ?, ?, 'repo', ?, 'public_search',
        ?, ?, 'approved', 1800000, ?, 'watching', ?, ?, ?, ?, 'chat_dream', 0)
    `).run(
      watchId,
      CHAT_AMBIENT_GRANT_ID,
      `chat_msg:seed-${i}`,
      `Seeded Repo ${i}`,
      `Anchor ${i}`,
      `org/repo-${i}`,
      `https://api.github.com/repos/org/repo-${i}/releases/latest`,
      `org/repo-${i}`,
      ts,
      ts + 30 * dayMs,
      ts,
      ts,
      ts,
    )
  }
}

describe('memory-pipeline-telemetry, provenance readback, and recall observation extensions', () => {
  it('discards rolled-back transaction telemetry on commitChatRadarDream stale abort and preserves committed retry telemetry', () => {
    const dir = tempDir('hch-tel-radar-rollback-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, baseNow - 10 * dayMs)
    changeAmbientGrant(db, CHAT_AMBIENT_GRANT_ID, { action: 'enable', grantGeneration: 1 }, baseNow - 10 * dayMs)

    // Fill inferred watch limit (5) so a new explicit/inferred watch triggers eviction,
    // and add 2 more candidates so the 3rd new non-explicit watch hits watch_dream_per_run_cap.
    seedInferredChatWatches(db, 5, baseNow - 9 * dayMs)

    const m0 = addHumanTurn(db, primary, 'Earlier check across all topics', baseNow - 3 * dayMs)
    const m1 = addHumanTurn(db, primary, 'Check vercel/next.js updates', baseNow - 2 * hourMs)
    const m2 = addHumanTurn(db, primary, 'Check prisma/prisma releases', baseNow - hourMs)
    const m3 = addHumanTurn(db, primary, 'Check sveltejs/svelte releases', baseNow - 30 * 60_000)

    const badSnapshot = {
      chatGrantGeneration: 1,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
      memoryRevision: readMemory(db).revision,
      groups: [{
        sessionId: primary,
        title: null,
        cwd: null,
        fromSeq: 9999, // triggers watermark conflict -> SQLite rollback -> status: 'stale'
        toSeq: 10000,
        messages: [
          { id: m1.id, seq: m1.seq, date: '2026-12-18', createdAtMs: m1.createdAtMs, episodeKey: 'ep1', human: m1.text, precedingAssistant: '', replyAssistant: '' },
          { id: m2.id, seq: m2.seq, date: '2026-12-18', createdAtMs: m2.createdAtMs, episodeKey: 'ep1', human: m2.text, precedingAssistant: '', replyAssistant: '' },
          { id: m3.id, seq: m3.seq, date: '2026-12-18', createdAtMs: m3.createdAtMs, episodeKey: 'ep1', human: m3.text, precedingAssistant: '', replyAssistant: '' },
        ],
      }],
    }

    const candidates = [
      {
        topicKey: 'vercel/next.js',
        title: 'vercel/next.js',
        anchor: 'Tracking vercel/next.js releases',
        entityKind: 'repo',
        entityId: 'vercel/next.js',
        publicSearchQuery: 'vercel/next.js',
        basis: 'independent_recurring_interest' as const,
        evidenceMessageIds: [m1.id],
        shouldSaveInterestMemory: false,
        shouldTrackPublicWatch: true,
        watchPlan: {
          kind: 'unanswered_question' as const,
          title: 'vercel/next.js',
          userContextAnchor: 'Tracking vercel/next.js releases',
          entityKind: 'repo' as const,
          entityId: 'vercel/next.js',
          queryTemplate: 'public_search' as const,
          resolvedPublicQuery: 'https://api.github.com/repos/vercel/next.js/releases/latest',
          publicSearchQuery: 'vercel/next.js',
        },
      },
      {
        topicKey: 'prisma/prisma',
        title: 'prisma/prisma',
        anchor: 'Tracking prisma/prisma releases',
        entityKind: 'repo',
        entityId: 'prisma/prisma',
        publicSearchQuery: 'prisma/prisma',
        basis: 'independent_recurring_interest' as const,
        evidenceMessageIds: [m2.id],
        shouldSaveInterestMemory: false,
        shouldTrackPublicWatch: true,
        watchPlan: {
          kind: 'unanswered_question' as const,
          title: 'prisma/prisma',
          userContextAnchor: 'Tracking prisma/prisma releases',
          entityKind: 'repo' as const,
          entityId: 'prisma/prisma',
          queryTemplate: 'public_search' as const,
          resolvedPublicQuery: 'https://api.github.com/repos/prisma/prisma/releases/latest',
          publicSearchQuery: 'prisma/prisma',
        },
      },
      {
        topicKey: 'sveltejs/svelte',
        title: 'sveltejs/svelte',
        anchor: 'Tracking sveltejs/svelte releases',
        entityKind: 'repo',
        entityId: 'sveltejs/svelte',
        publicSearchQuery: 'sveltejs/svelte',
        basis: 'independent_recurring_interest' as const,
        evidenceMessageIds: [m3.id],
        shouldSaveInterestMemory: false,
        shouldTrackPublicWatch: true,
        watchPlan: {
          kind: 'unanswered_question' as const,
          title: 'sveltejs/svelte',
          userContextAnchor: 'Tracking sveltejs/svelte releases',
          entityKind: 'repo' as const,
          entityId: 'sveltejs/svelte',
          queryTemplate: 'public_search' as const,
          resolvedPublicQuery: 'https://api.github.com/repos/sveltejs/svelte/releases/latest',
          publicSearchQuery: 'sveltejs/svelte',
        },
      },
    ]

    // Simulate multi-episode carryover so passesChatPromotionBasis qualifies on the candidate
    for (const cand of candidates) {
      db.prepare(`
        INSERT INTO chat_interest_candidates (
          id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
          evidence_message_ids_json, episode_keys_json, first_evidence_at_ms, last_evidence_at_ms,
          expires_at_ms, guard_checked_forget_revision, status, updated_at_ms
        ) VALUES (?, ?, ?, ?, 'repo', ?, ?, ?, '["ep0"]', ?, ?, ?, 0, 'active', ?)
      `).run(
        randomUUID(),
        cand.topicKey,
        cand.title,
        cand.anchor,
        cand.entityId,
        cand.publicSearchQuery,
        JSON.stringify([m0.id]),
        baseNow - 3 * dayMs,
        baseNow - 3 * dayMs,
        baseNow + 30 * dayMs,
        baseNow - 3 * dayMs,
      )
    }

    const rolledBackBuffer = createAttemptTelemetryBuffer()
    const staleRes = commitChatRadarDream(db, badSnapshot, {
      candidates,
      memoryEdits: [],
      resolutions: [],
      now: baseNow,
      redact: (s) => s,
    }, rolledBackBuffer)
    expect(staleRes.status).toBe('stale')
    expect(rolledBackBuffer.drops).toEqual({})
    expect(rolledBackBuffer.capacityBlockedCandidates).toEqual([])
    expect(rolledBackBuffer.promotedCandidateIds).toEqual([])
    expect(rolledBackBuffer.watermarksAdvanced).toBe(0)

    // Retry with valid watermark -> commits cleanly and records exact drops/capacity blocks/promotions
    const validSnapshot = {
      ...badSnapshot,
      groups: [{
        ...badSnapshot.groups[0]!,
        fromSeq: 0,
        toSeq: m3.seq,
      }],
    }
    const committedBuffer = createAttemptTelemetryBuffer()
    const committedRes = commitChatRadarDream(db, validSnapshot, {
      candidates,
      memoryEdits: [],
      resolutions: [],
      now: baseNow,
      redact: (s) => s,
    }, committedBuffer)
    expect(committedRes.status).toBe('committed')
    expect(committedRes.watchesCreated).toBe(2)
    expect(committedBuffer.drops.watch_inferred_evicted).toBe(2)
    expect(committedBuffer.drops.watch_dream_per_run_cap).toBe(1)
    expect(committedBuffer.capacityBlockedCandidates).toHaveLength(1)
    expect(committedBuffer.capacityBlockedCandidates[0]?.reason).toBe('watch_dream_per_run_cap')
    expect(committedBuffer.promotedCandidateIds).toHaveLength(2)
    expect(committedBuffer.watermarksAdvanced).toBe(1)
    expect(vault.status().status).toBe('ready')
  })

  it('guarantees emitOnce prevents duplicate failure emission when post-commit notify or finally throws', async () => {
    const dir = tempDir('hch-tel-emit-once-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, baseNow - 5 * dayMs)
    changeAmbientGrant(db, CHAT_AMBIENT_GRANT_ID, { action: 'enable', grantGeneration: 1 }, baseNow - 5 * dayMs)
    const msg = addHumanTurn(db, primary, 'Track facebook/react releases please', baseNow - 2 * hourMs)

    const radarEvents: MemoryPipelineEvent[] = []
    await expect(runChatRadarDream(db, {
      vault,
      shutdown: new AbortController().signal,
      now: () => baseNow,
      memoryPipelineObserver: (ev) => radarEvents.push(ev),
      onAmbientChanged: () => {
        throw new Error('post_commit_notify_boom')
      },
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'facebook/react',
              title: 'facebook/react',
              anchor: 'User explicitly wants to track facebook/react releases',
              entityKind: 'repo',
              entityId: 'facebook/react',
              publicSearchQuery: 'facebook/react',
              watchKind: 'release_watch',
              basis: 'explicit_tracking_request',
              evidenceMessageIds: [msg.id],
              shouldSaveInterestMemory: false,
              shouldTrackPublicWatch: true,
            }],
            resolutions: [],
          })
        },
      },
    })).rejects.toThrow('post_commit_notify_boom')

    expect(radarEvents).toHaveLength(1)
    expect(radarEvents[0]).toMatchObject({
      stage: 'chat_radar_dream',
      outcome: 'committed',
      watchesCreated: 1,
      watermarksAdvanced: 1,
    })

    // Test createEmitOnce directly for memory_dream finally-style post-commit throw
    const dreamEvents: MemoryPipelineEvent[] = []
    const emitOnce = createEmitOnce((ev) => dreamEvents.push(ev))
    expect(() => {
      try {
        emitOnce({ stage: 'memory_dream', outcome: 'committed', appliedCount: 1, timestampMs: baseNow })
      } finally {
        // Simulating a finally throw caught by an outer handler trying to emit error
        emitOnce({ stage: 'memory_dream', outcome: 'error', reason: 'finally_boom', timestampMs: baseNow })
      }
    }).not.toThrow()
    expect(dreamEvents).toHaveLength(1)
    expect(dreamEvents[0]?.outcome).toBe('committed')
  })

  it('attributes B2 invalid watch plan vs unqualified watch and records review/dream drops', async () => {
    const dir = tempDir('hch-tel-b2-review-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, baseNow - 5 * dayMs)
    changeAmbientGrant(db, CHAT_AMBIENT_GRANT_ID, { action: 'enable', grantGeneration: 1 }, baseNow - 5 * dayMs)

    const m1 = addHumanTurn(db, primary, 'Track invalid query without repo', baseNow - 2 * hourMs, { reviewed: false })
    const m2 = addHumanTurn(db, primary, 'Interested in golang/go releases once', baseNow - hourMs, { reviewed: false })

    // 1. Review window with invalid sourceMessageIds and invalid target
    const reviewEvents: MemoryPipelineEvent[] = []
    const window = claimReview(db, primary, baseNow, 'consolidate')!
    expect(window).toBeDefined()
    let reviewCall = 0
    await reviewWindow(db, window, {
      vault,
      shutdown: new AbortController().signal,
      now: () => baseNow,
      memoryPipelineObserver: (ev) => reviewEvents.push(ev),
      channel: {
        async infer() {
          reviewCall++
          if (reviewCall === 1) return JSON.stringify({ decision: 'distill' })
          return JSON.stringify({
            operations: [
              { op: 'add', bucket: 'user', category: 'preference', content: 'Valid fact', sourceMessageIds: ['nonexistent-msg'] },
              { op: 'retire', bucket: 'user', targets: ['missing-target'] },
              { op: 'add', bucket: 'user', category: 'preference', content: 'Prefers TypeScript', sourceMessageIds: [m1.id] },
            ],
          })
        },
      },
    })
    expect(reviewEvents).toHaveLength(1)
    expect(reviewEvents[0]).toMatchObject({
      stage: 'memory_review',
      outcome: 'committed',
      appliedCount: 1,
      watermarksAdvanced: 1,
      drops: {
        review_invalid_source_ids: 1,
        review_invalid_target: 1,
      },
    })

    // 2. Chat Radar Dream B2 drop attribution
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'memory',
      category: 'ongoing_fact',
      content: 'Monitoring Rust async ecosystem',
      sourceMessageIds: [m1.id],
    }], {
      snapshotRevision: readMemory(db).revision,
      now: baseNow - 30 * 60_000,
      redact: (s) => s,
      author: { kind: 'reviewer', sessionId: primary },
    })
    const ongoingHandle = readMemory(db).items.find((item) => item.category === 'ongoing_fact')!.handle!

    const radarEvents: MemoryPipelineEvent[] = []
    await runChatRadarDream(db, {
      vault,
      shutdown: new AbortController().signal,
      now: () => baseNow,
      memoryPipelineObserver: (ev) => radarEvents.push(ev),
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [
              {
                topicKey: 'bad-plan-topic',
                title: 'Bad Plan Topic',
                anchor: 'Bad plan anchor',
                entityKind: 'repo',
                publicSearchQuery: '!!!', // invalid watch plan -> watch_plan_invalid only; private ongoing_fact still eligible
                basis: 'independent_recurring_interest',
                evidenceMessageIds: [m1.id],
                shouldSaveInterestMemory: true,
                memoryFact: 'Interested in bad plan topic',
                memoryCategory: 'ongoing_fact',
                shouldTrackPublicWatch: true,
              },
              {
                topicKey: 'golang/go',
                title: 'golang/go',
                anchor: 'Tracking golang/go releases',
                entityKind: 'repo',
                entityId: 'golang/go',
                publicSearchQuery: 'golang/go',
                basis: 'independent_recurring_interest',
                evidenceMessageIds: [m2.id],
                shouldSaveInterestMemory: true,
                memoryFact: 'Interested in golang/go',
                memoryCategory: 'ongoing_fact',
                shouldTrackPublicWatch: true,
              },
              {
                topicKey: 'unqualified-replace-topic',
                title: 'Rust Async',
                anchor: 'Track Rust async updates',
                entityKind: 'topic',
                entityId: 'rust async',
                publicSearchQuery: 'rust async',
                basis: 'independent_recurring_interest',
                evidenceMessageIds: [m2.id],
                shouldSaveInterestMemory: true,
                memoryOp: 'replace',
                memoryTargets: [ongoingHandle],
                memoryFact: 'Updated Rust async note',
                shouldTrackPublicWatch: true,
              },
            ],
            resolutions: [],
          })
        },
      },
    })
    expect(radarEvents).toHaveLength(1)
    expect(radarEvents[0]).toMatchObject({
      stage: 'chat_radar_dream',
      outcome: 'committed',
      observationsProposed: 1,
      drops: {
        watch_plan_invalid: 1,
        watch_basis_unqualified: 2,
        memory_ineligible_unqualified_watch: 1,
      },
    })
    expect(radarEvents[0]?.drops?.memory_ineligible_invalid_watch_plan).toBeUndefined()
    expect(readMemory(db).items.some((item) => item.content === 'Interested in bad plan topic')).toBe(true)
    expect(readMemory(db).items.some((item) => item.content === 'Updated Rust async note')).toBe(false)
    const goCand = db.prepare('SELECT linked_observation_id FROM chat_interest_candidates WHERE topic_key = ?')
      .get('golang/go') as { linked_observation_id: string | null } | undefined
    expect(goCand?.linked_observation_id).toBeTruthy()
  })

  it('preserves batch 1 committed drops and discards batch 2 uncommitted drops in multi-batch sweepForgottenChatRadar', async () => {
    const dir = tempDir('hch-tel-sweep-batch-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, baseNow - 5 * dayMs)
    changeAmbientGrant(db, CHAT_AMBIENT_GRANT_ID, { action: 'enable', grantGeneration: 1 }, baseNow - 5 * dayMs)

    // Seed an active memory item and forget it to create a forgotten guard
    const seededMsg = addHumanTurn(db, primary, 'My secret project is ApolloNine', baseNow - 3 * dayMs)
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'memory',
      category: 'ongoing_fact',
      content: 'Secret project is ApolloNine',
      sourceMessageIds: [seededMsg.id],
    }], {
      snapshotRevision: readMemory(db).revision,
      now: baseNow - 2 * dayMs,
      redact: (s) => s,
      author: { kind: 'reviewer', sessionId: primary },
    })
    const activeItem = readMemory(db).items[0]!

    // Seed 70 archived exchanges so sweepForgottenChatRadar takes 2 batches (batch limit = 64).
    // Include ApolloNine in one old exchange (batch 2, lowest settled_order) and one recent exchange (batch 1, highest settled_order).
    const exIds: string[] = []
    const baseSec = baseNow - dayMs
    for (let i = 0; i < 70; i++) {
      const msg = addHumanTurn(db, primary, i === 69 || i === 0 ? `Note about ApolloNine #${i}` : `Normal note #${i}`, baseSec + i * 1000)
      exIds.push(msg.id)
      db.prepare(`
        INSERT INTO archived_exchanges (
          user_message_id, session_id, user_seq, settled_seq, settled_order,
          entry_kind, user_excerpt, assistant_excerpt, attachment_summary, report_names, settled_at_ms
        ) VALUES (?, ?, ?, ?, ?, 'exchange', ?, 'ok', '', '[]', ?)
      `).run(
        msg.id,
        primary,
        msg.seq,
        msg.seq,
        i + 1,
        i === 69 || i === 0 ? `ApolloNine ${i}` : `Normal ${i}`,
        baseSec + i * 1000,
      )
    }

    forgetMemoryItem(db, activeItem.id, baseNow - 1000, (s) => s)

    const sweepEvents: MemoryPipelineEvent[] = []
    let batchInferCalls = 0
    const status = await sweepForgottenChatRadar(db, {
      vault,
      shutdown: new AbortController().signal,
      now: () => baseNow,
      memoryPipelineObserver: (ev) => sweepEvents.push(ev),
      channel: {
        async infer() {
          batchInferCalls++
          if (batchInferCalls === 1) {
            return JSON.stringify({
              matchedWatchIds: [],
              matchedCandidateIds: [],
              matchedExchangeIds: [exIds[69]!],
            })
          }
          // Batch 2 fails with unavailable model -> batch 2 deferred, batch 1 committed drops MUST be preserved!
          return undefined
        },
      },
    })

    expect(status).toBe('deferred')
    expect(batchInferCalls).toBe(2)
    expect(sweepEvents).toHaveLength(1)
    expect(sweepEvents[0]).toMatchObject({
      stage: 'chat_forget_sweep',
      outcome: 'deferred',
      reason: 'model_unavailable',
      appliedCount: 1,
      drops: { guard_blocked_semantic: 1 },
    })
  })

  it('emits coordinator short-circuit reasons and attaches chatRadar on maintain()', async () => {
    const dir = tempDir('hch-tel-coord-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, baseNow - 5 * dayMs)
    changeAmbientGrant(db, CHAT_AMBIENT_GRANT_ID, { action: 'enable', grantGeneration: 1 }, baseNow - 5 * dayMs)
    // Legacy over-budget store forces migration.status !== 'complete' -> coordinator short-circuits dream & radar!
    importLegacyMemory(db, [{ key: 'user', content: 'Legacy user note '.repeat(400), revision: 1, updatedAtMs: baseNow - 4 * dayMs }], 1, 10)
    addHumanTurn(db, primary, 'Recent chat message', baseNow - 2 * hourMs)

    const events: MemoryPipelineEvent[] = []
    const coordinator = createMemoryCoordinator(db, {
      vault,
      shutdown: new AbortController().signal,
      now: () => baseNow,
      isIdle: () => true,
      publish: () => {},
      memoryPipelineObserver: (ev) => events.push(ev),
      channel: {
        async infer() {
          return undefined
        },
      },
    })
    try {
      const res = await coordinator.consolidate()
      expect(res.result.dream).toBe('deferred')
      expect((res.result as { chatRadar?: unknown }).chatRadar).toBe('idle')
      expect(events.some((e) => e.stage === 'memory_dream' && e.outcome === 'deferred' && e.reason === 'deferred_migration_or_review')).toBe(true)
      expect(events.some((e) => e.stage === 'chat_radar_dream' && e.outcome === 'skipped' && e.reason === 'skipped_by_coordinator')).toBe(true)
    } finally {
      await coordinator.close()
    }
  })

  it('enforces VIEW forgotten suppression, fallback JOIN, fail-closed, and strict lineage checks in provenance readback', () => {
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, baseNow - 5 * dayMs)
    const sharedMsg = addHumanTurn(db, primary, 'Shared message for active and forgotten facts', baseNow - 4 * dayMs)
    const activeMsg = addHumanTurn(db, primary, 'Direct message for active fact', baseNow - 3 * dayMs)
    const predMsg = addHumanTurn(db, primary, 'Original predecessor fact message', baseNow - 2 * dayMs)

    // Create item1 (active) with sharedMsg + activeMsg
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'user',
      category: 'preference',
      factKey: 'coffee_pref',
      content: 'Drinks espresso',
      sourceMessageIds: [sharedMsg.id, activeMsg.id],
    }], {
      snapshotRevision: readMemory(db).revision,
      now: baseNow - 2 * dayMs,
      redact: (s) => s,
      author: { kind: 'reviewer', sessionId: primary },
    })

    // Create item2 sharing sharedMsg, then forget item2 -> sharedMsg MUST be suppressed via forgotten_memory_sources VIEW!
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'user',
      category: 'user_profile',
      factKey: 'secret_fact',
      content: 'Secret detail',
      sourceMessageIds: [sharedMsg.id],
    }], {
      snapshotRevision: readMemory(db).revision,
      now: baseNow - dayMs,
      redact: (s) => s,
      author: { kind: 'router' },
    })
    const secretItem = readMemory(db).items.find((i) => i.factKey === 'secret_fact')!
    forgetMemoryItem(db, secretItem.id, baseNow - hourMs, (s) => s)

    // Create predecessor -> replaced by successor
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'memory',
      category: 'ongoing_fact',
      factKey: 'city_stay',
      content: 'Lives in Tokyo',
      sourceMessageIds: [predMsg.id],
    }], {
      snapshotRevision: readMemory(db).revision,
      now: baseNow - dayMs,
      redact: (s) => s,
      author: { kind: 'reviewer', sessionId: primary },
    })
    const predItem = readMemory(db).items.find((i) => i.factKey === 'city_stay')!
    commitMemoryEdits(db, [{
      op: 'replace',
      bucket: 'memory',
      targets: [predItem.handle!],
      category: 'ongoing_fact',
      content: 'Moved to Kyoto',
      sourceMessageIds: [activeMsg.id],
    }], {
      snapshotRevision: readMemory(db).revision,
      now: baseNow - 10_000,
      redact: (s) => s,
      author: { kind: 'dream' },
    })

    // 1. Inside readTransaction (nested transaction safety) + VIEW suppression
    const state = readEvaluationChatDreamStateFromDb(db, baseNow)
    const coffeeEntry = Object.values(state.memoryProvenanceByItemId).find((e) => e.factKey === 'coffee_pref')!
    expect(coffeeEntry).toBeDefined()
    expect('content' in coffeeEntry).toBe(false)
    expect(coffeeEntry.directSourceMessageIds).toEqual([activeMsg.id]) // sharedMsg suppressed!
    expect(coffeeEntry.hadReplacement).toBe(false)
    expect(coffeeEntry.lineageBroken).toBe(false)

    const kyotoEntry = Object.values(state.memoryProvenanceByItemId).find((e) => e.authorKind === 'dream')!
    expect('content' in kyotoEntry).toBe(false)
    expect(kyotoEntry.directSourceMessageIds).toEqual([activeMsg.id])
    expect(kyotoEntry.lineageSourceMessageIds).toEqual([predMsg.id])
    expect(kyotoEntry.replacedItemIds).toEqual([predItem.id])
    expect(kyotoEntry.hadReplacement).toBe(true)
    expect(kyotoEntry.lineageBroken).toBe(false)

    // 2. Fallback JOIN when forgotten_memory_sources VIEW is missing
    db.exec('DROP VIEW forgotten_memory_sources')
    const fallbackProv = readTransaction(db, () => readEvaluationMemoryProvenance(db))
    expect(fallbackProv[coffeeEntry.itemId]!.directSourceMessageIds).toEqual([activeMsg.id])

    // 3. Broken lineage: remove replace event -> hadReplacement stays true, lineageBroken=true, lineage cleared
    db.prepare("DELETE FROM memory_events WHERE op = 'replace' AND successor_id = ?").run(kyotoEntry.itemId)
    const brokenMissingEdge = readEvaluationMemoryProvenance(db)[kyotoEntry.itemId]!
    expect(brokenMissingEdge.hadReplacement).toBe(true)
    expect(brokenMissingEdge.lineageBroken).toBe(true)
    expect(brokenMissingEdge.lineageSourceMessageIds).toEqual([])
    expect(brokenMissingEdge.replacedItemIds).toEqual([])

    // 4. Restore replace event, then mark predecessor status = 'active' -> fails predRow.status !== 'superseded'
    db.prepare(`
      INSERT INTO memory_events (revision, op, item_id, successor_id, bucket, author_kind, created_at_ms)
      VALUES (99, 'replace', ?, ?, 'memory', 'dream', ?)
    `).run(predItem.id, kyotoEntry.itemId, baseNow)
    db.prepare("UPDATE memory_items SET status = 'active', retired_revision = NULL WHERE id = ?").run(predItem.id)
    const brokenPredStatus = readEvaluationMemoryProvenance(db)[kyotoEntry.itemId]!
    expect(brokenPredStatus.hadReplacement).toBe(true)
    expect(brokenPredStatus.lineageBroken).toBe(true)
    expect(brokenPredStatus.lineageSourceMessageIds).toEqual([])

    // 5. Cycle detection (superseded_by_id + replace edge cycle)
    db.prepare("UPDATE memory_items SET status = 'superseded', retired_revision = created_revision + 1, superseded_by_id = ? WHERE id = ?").run(kyotoEntry.itemId, predItem.id)
    db.prepare('UPDATE memory_items SET superseded_by_id = ? WHERE id = ?').run(predItem.id, kyotoEntry.itemId)
    db.prepare(`
      INSERT INTO memory_events (revision, op, item_id, successor_id, bucket, author_kind, created_at_ms)
      VALUES (100, 'replace', ?, ?, 'memory', 'dream', ?)
    `).run(kyotoEntry.itemId, predItem.id, baseNow)
    const brokenCycle = readEvaluationMemoryProvenance(db)[kyotoEntry.itemId]!
    expect(brokenCycle.hadReplacement).toBe(true)
    expect(brokenCycle.lineageBroken).toBe(true)
    expect(brokenCycle.lineageSourceMessageIds).toEqual([])

    // 6. Depth > 16 detection
    const chainIds = Array.from({ length: 18 }, () => randomUUID())
    for (let i = 0; i < chainIds.length; i++) {
      const isRoot = i === 0
      const succId = isRoot ? null : chainIds[i - 1]!
      db.prepare(`
        INSERT INTO memory_items (id, handle, category, fact_key, content, status, superseded_by_id, created_revision, retired_revision, created_at_ms, updated_at_ms)
        VALUES (?, ?, 'ongoing_fact', ?, ?, ?, ?, 101, ?, ?, ?)
      `).run(
        chainIds[i]!,
        `m${900 + i}`,
        `chain_${i}`,
        `Chain item ${i}`,
        isRoot ? 'active' : 'superseded',
        succId,
        isRoot ? null : 102,
        baseNow,
        baseNow,
      )
      if (succId) {
        db.prepare(`
          INSERT INTO memory_events (revision, op, item_id, successor_id, bucket, author_kind, created_at_ms)
          VALUES (101, 'replace', ?, ?, 'memory', 'dream', ?)
        `).run(chainIds[i]!, succId, baseNow)
      }
    }
    const brokenDepth = readEvaluationMemoryProvenance(db)[chainIds[0]!]!
    expect(brokenDepth.hadReplacement).toBe(true)
    expect(brokenDepth.lineageBroken).toBe(true)
    expect(brokenDepth.lineageSourceMessageIds).toEqual([])
    expect(brokenDepth.replacedItemIds).toEqual([])

    // 7. Fail-closed when both forgotten_memory_sources VIEW and memory_item_sources TABLE are missing
    db.exec('DROP TABLE memory_item_sources')
    const failClosed = readEvaluationMemoryProvenance(db)
    expect(failClosed[coffeeEntry.itemId]!.directSourceMessageIds).toEqual([])
  })

  it('populates RecallObservation sessionId/ownerTurnId/sourceThreadId/retrievedIds without leaking legacy id===factKey or cancelled calls', async () => {
    const dir = tempDir('hch-tel-recall-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const epoch = randomUUID()
    const primary = initializePrimary(db, baseNow - 5 * dayMs)
    const events = createGatewayEvents()
    const shutdown = new AbortController()
    const permissions = createPermissionCoordinator(db, epoch, events, async () => undefined, shutdown.signal, 60_000, () => {})
    const attachments = createAttachmentStore(db, dir)

    importConversationHistoryInDb(db, {
      sessionId: primary,
      importId: 'recall-tel-seed',
      referenceNowMs: baseNow - dayMs,
      sessions: [{
        externalSessionId: 'hist-tel',
        title: 'Nebula deployment',
        timestampMs: baseNow - 2 * dayMs,
        messages: [
          { role: 'user', content: 'Remember codename NebulaOrbit for staging.' },
          { role: 'assistant', content: 'Noted NebulaOrbit.' },
        ],
      }],
    })

    // Seed one v2 memory (with handle) AND one legacy memory (handle = null, id = factKey)
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'user',
      category: 'preference',
      factKey: 'shell_pref',
      content: 'Uses zsh with starship',
    }], { now: baseNow - dayMs, snapshotRevision: readMemory(db).revision, author: { kind: 'router' }, redact: (s) => s })
    db.prepare(`
      INSERT INTO memory_items (id, handle, category, fact_key, content, status, created_revision, created_at_ms, updated_at_ms)
      VALUES ('legacy_user_000000', NULL, 'user_profile', 'legacy_user_000000', 'Legacy fact text', 'active', 1, ?, ?)
    `).run(baseNow - dayMs, baseNow - dayMs)
    db.prepare("UPDATE memory_items SET handle = NULL WHERE id = 'legacy_user_000000'").run()

    const routerObs: RecallObservation[] = []
    const workerObs: RecallObservation[] = []
    const broker = await createMcpBroker({
      db,
      runEpoch: epoch,
      events,
      permissions,
      vault,
      recallObserver: (obs) => workerObs.push(obs),
    })

    try {
      const admitted = admitPrimaryMessage(db, primary, { localId: 'r1', text: 'Check NebulaOrbit' }, {
        now: baseNow - 5000, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
      })
      if (admitted.result !== 'created') throw new Error('expected created')
      const routerTask = claimTask(db, primary, 'router', epoch, baseNow - 4000)!
      const snapshot = readTaskContext(db, routerTask)

      let isLive = true
      let dropLiveInsideRecall = false
      const { tool } = createRouterTools(db, routerTask, {
        maxSettledOrder: snapshot.maxSettledOrder,
        vault,
        recall: (boundary, args, router, tz, onRetrieved) => {
          const res = broker.readRecall(boundary, args, router, tz, onRetrieved)
          if (dropLiveInsideRecall) isLive = false
          return res
        },
        recallObserver: (obs) => routerObs.push(obs),
        attachments,
        valid: () => isLive,
        signal: shutdown.signal,
        opening: () => '',
        onMutation: () => {},
      })

      // 1. Router query -> retrieves exchange ref + sessionId + ownerTurnId
      const queryRes = await tool({
        name: 'recall_context',
        callId: 'call-q1',
        input: { query: 'NebulaOrbit' },
      }) as { pointers?: Array<{ pointer: unknown }> }
      expect(routerObs).toHaveLength(1)
      expect(routerObs[0]).toMatchObject({
        caller: 'router',
        mode: 'query',
        outcome: 'ok',
        sessionId: primary,
        ownerTurnId: routerTask.id,
        candidateCount: 1,
      })
      expect(routerObs[0]!.retrievedIds).toHaveLength(1)
      expect(routerObs[0]!.retrievedIds![0]!.kind).toBe('exchange')

      // 2. Router memory shorthand with v2 handle -> uses handle (NOT factKey)
      routerObs.length = 0
      await tool({
        name: 'recall_context',
        callId: 'call-m-v2',
        input: { category: 'preference', factKey: 'shell_pref' },
      })
      const v2Row = db.prepare("SELECT handle FROM memory_items WHERE fact_key = 'shell_pref'").get() as { handle: string }
      expect(routerObs[0]!.retrievedIds).toEqual([{ kind: 'memory', id: v2Row.handle }])
      expect(routerObs[0]!.memoryRefUnavailable).toBeUndefined()

      // 3. Router memory shorthand with legacy item (no handle) -> MUST NOT leak legacy_user_000000
      routerObs.length = 0
      await tool({
        name: 'recall_context',
        callId: 'call-m-legacy',
        input: { category: 'user_profile', factKey: 'legacy_user_000000' },
      })
      expect(routerObs[0]!.retrievedIds).toEqual([])
      expect(routerObs[0]!.memoryRefUnavailable).toBe(true)

      // 4. Router message pointer (with attachment metadata) -> emits kind: 'message' (not 'exchange' or attachment id)
      routerObs.length = 0
      const msgRes = await tool({
        name: 'recall_context',
        callId: 'call-msg',
        input: {
          pointer: {
            kind: 'message',
            sessionId: primary,
            id: admitted.message.id,
            seq: admitted.message.seq,
            version: routerDigest('Check NebulaOrbit'),
          },
        },
      }) as { text?: string }
      expect(msgRes.text).toContain('NebulaOrbit')
      expect(routerObs[0]!.retrievedIds).toEqual([{ kind: 'message', id: admitted.message.id }])

      // 5. Event-scoped router with single allowedThreadIds -> populates sourceThreadId
      const createdThread = transaction(db, () => createTaskThreadInTransaction(
        db,
        primary,
        { localId: 'thread-1', title: 'Subthread', text: 'Investigate' },
        { now: baseNow - 3000, runEpoch: epoch, maxPromptBytes },
        { key: 'thread-1', watermark: routerTask.inputWatermarkSeq },
      ))
      if (createdThread.result !== 'created') throw new Error('expected created thread')
      const threadId = createdThread.taskThread.sessionId
      db.prepare(`
        INSERT INTO task_thread_supervisor_jobs (
          source_turn_id, primary_session_id, thread_session_id, source_status, status, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, 'completed', 'running', ?, ?)
      `).run(routerTask.id, primary, threadId, baseNow, baseNow)

      const threadObs: RecallObservation[] = []
      const eventTools = createRouterTools(db, {
        kind: 'event',
        ownerTurnId: routerTask.id,
        sessionId: primary,
        memoryRevision: routerTask.memoryRevision,
        inputWatermarkSeq: routerTask.inputWatermarkSeq,
      }, {
        maxSettledOrder: snapshot.maxSettledOrder,
        recall: broker.readRecall,
        recallObserver: (obs) => threadObs.push(obs),
        signal: shutdown.signal,
        opening: () => '',
        onMutation: () => {},
        eventScope: {
          allowedThreadIds: new Set([threadId]),
          onAutoReply: () => ({ ok: false, error: 'unused' }),
        },
      })
      await eventTools.tool({
        name: 'recall_context',
        callId: 'call-thread-q',
        input: { query: 'NebulaOrbit' },
      })
      expect(threadObs[0]).toMatchObject({
        sessionId: primary,
        ownerTurnId: routerTask.id,
        sourceThreadId: threadId,
      })

      // 6. Cancelled/non-live call mid-recall does not leak collectedRefs
      routerObs.length = 0
      dropLiveInsideRecall = true
      const deadRes = await tool({
        name: 'recall_context',
        callId: 'call-dead',
        input: { query: 'NebulaOrbit' },
      }) as { error?: string }
      expect(deadRes.error).toBeDefined()
      expect(routerObs).toHaveLength(1)
      expect(routerObs[0]!.outcome).toBe('error')
      expect(routerObs[0]!.retrievedIds).toBeUndefined()

      // 7. Worker dispatchRecall (ok + error branch) includes boundary.sessionId
      const workerBoundary = {
        sessionId: primary,
        watermarkSeq: routerTask.inputWatermarkSeq,
        maxSettledOrder: snapshot.maxSettledOrder,
      }
      dispatchRecall(db, vault, workerBoundary, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'recall_context', arguments: { query: 'NebulaOrbit' } },
      }, (obs) => workerObs.push(obs))
      expect(workerObs.at(-1)).toMatchObject({
        caller: 'worker',
        outcome: 'ok',
        sessionId: primary,
        candidateCount: 1,
      })
      expect(workerObs.at(-1)!.retrievedIds?.[0]?.kind).toBe('exchange')

      expect(() => dispatchRecall(db, vault, workerBoundary, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'recall_context', arguments: {} },
      }, (obs) => workerObs.push(obs))).toThrow()
      expect(workerObs.at(-1)).toMatchObject({
        caller: 'worker',
        outcome: 'error',
        sessionId: primary,
      })
      expect(workerObs.at(-1)!.retrievedIds).toBeUndefined()

      expect(queryRes.pointers?.length).toBeGreaterThanOrEqual(1)
      completeTask(db, routerTask, 'completed', baseNow, null, { text: 'done', attachments: [] })
    } finally {
      await broker.close()
    }
  })

  it('discards commitDream buffer on watermark conflict rollback and populates watermarksAdvanced on commit', () => {
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, baseNow - 5 * dayMs)
    const dreamMsg = addHumanTurn(db, primary, 'Cross session note for dream', baseNow - 1000)
    const dreamSnap = claimDream(db, baseNow)!
    expect(dreamSnap).toBeDefined()
    const badDreamBuf = createAttemptTelemetryBuffer()
    expect(() => commitDream(db, {
      ...dreamSnap,
      groups: [{
        session: primary,
        title: null,
        cwd: null,
        fromSeq: 9999,
        toSeq: 10000,
        messages: [{ id: dreamMsg.id, date: '2026-12-18', human: dreamMsg.text }],
      }],
    }, [{
      op: 'add',
      bucket: 'user',
      category: 'preference',
      content: 'Should roll back on watermark conflict',
      sourceMessageIds: [dreamMsg.id],
    }], baseNow, (s) => s, badDreamBuf)).toThrow('memory_dream_watermark_conflict')
    expect(badDreamBuf.watermarksAdvanced).toBe(0)
  })

  it('emits chat_fast_radar telemetry with promotedCandidateIds', async () => {
    const dir = tempDir('hch-tel-fast-radar-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, baseNow - 5 * dayMs)
    changeAmbientGrant(db, CHAT_AMBIENT_GRANT_ID, { action: 'enable', grantGeneration: 1 }, baseNow - 5 * dayMs)
    const m1 = addHumanTurn(db, primary, 'Please watch anthropics/anthropic-sdk-typescript releases', baseNow - hourMs, { reviewed: false })
    const window = claimReview(db, primary, baseNow, 'turns')!
    expect(window).toBeDefined()

    const fastEvents: MemoryPipelineEvent[] = []
    let callIdx = 0
    const count = await runChatFastReview(db, window, {
      vault,
      shutdown: new AbortController().signal,
      now: () => baseNow,
      memoryPipelineObserver: (ev) => fastEvents.push(ev),
      channel: {
        async infer() {
          callIdx++
          if (callIdx === 1) return JSON.stringify({ decision: 'extract' })
          return JSON.stringify({
            watches: [{
              topicKey: 'anthropics/anthropic-sdk-typescript',
              title: 'anthropics/anthropic-sdk-typescript',
              anchor: 'Watch releases for anthropics/anthropic-sdk-typescript',
              entityKind: 'repo',
              publicSearchQuery: 'anthropics/anthropic-sdk-typescript',
              watchKind: 'release_watch',
              basis: 'explicit_tracking_request',
              evidenceMessageIds: [m1.id],
            }],
            resolutions: [],
          })
        },
      },
    })

    expect(count).toBe(1)
    expect(fastEvents).toHaveLength(1)
    expect(fastEvents[0]).toMatchObject({
      stage: 'chat_fast_radar',
      outcome: 'committed',
      sessionId: primary,
      watchesCreated: 1,
    })
    expect(fastEvents[0]!.promotedCandidateIds).toHaveLength(1)
  })
})
