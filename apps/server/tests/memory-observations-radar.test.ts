import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { chatInferredWatchLimit } from '../src/db/ambient-watch-chat.ts'
import { ambientWatches, createAmbientWatch } from '../src/db/ambient-watch.ts'
import { getAmbientGrant, readChatRadarDecisionRevision } from '../src/db/ambient.ts'
import {
  collectChatDreamCorpus,
  commitChatRadarDream,
  listActiveChatCandidates,
  listVisibleChatCandidatesForDream,
} from '../src/db/chat-dream-radar.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { memoryRevision, readMemory, recordHumanMemoryMessage } from '../src/db/memory-items.ts'
import {
  applyObservationCommitOps,
  maxChatRadarObservations,
  maxMemoryReviewDreamObservations,
  memoryObservationTtlMs,
} from '../src/db/memory-observations.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { CHAT_AMBIENT_GRANT_ID } from '../src/db/migration-chat-dream-radar.ts'
import { insertTimelineMessage } from '../src/db/sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import type { MemoryPipelineEvent } from '../src/memory-pipeline-telemetry.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { planPublicSearch } from '../src/services/ambient-query.ts'
import { chatDreamPrompt } from '../src/services/chat-dream-prompts.ts'
import { runChatRadarDream, type RunChatRadarDreamResult } from '../src/services/chat-dream-radar.ts'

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
  const maxSeq = Number(db.prepare('SELECT max(seq) AS seq FROM messages WHERE session_id = ?').get(sessionId)?.seq ?? msg.seq)
  db.prepare('UPDATE memory_review_watermarks SET reviewed_through_seq = max(reviewed_through_seq, ?) WHERE session_id = ?')
    .run(maxSeq, sessionId)
  return msg
}

describe('Chat Dream Radar Linked Observations (Track 2b Wave 1 Lane 1B)', () => {
  it('injects read-only provisionalObservations without id in payload and exposes no promoteObservationId in prompt', async () => {
    const dir = tempDir('hch-radar-obs-ro-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 5 * dayMs)
    const mObs = addHumanTurn(db, sessionId, 'Prefers compact tables over bullet lists', baseNow - 4 * dayMs)
    const mNew = addHumanTurn(db, sessionId, 'Checking sqlite-vec release notes', baseNow - hourMs)

    transaction(db, () => {
      applyObservationCommitOps(db, {
        ops: [{
          op: 'propose',
          opId: 'p1',
          origin: 'review',
          kind: 'response_style',
          bucket: 'user',
          draftFact: 'Prefers compact tables over bullet lists',
          scopeNote: 'Formatting preference',
          sourceMessageIds: [mObs.id],
          rawSourceMessageIds: [mObs.id],
        }],
        dispositions: [],
        visibleObservationIds: new Set(),
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - 3 * dayMs,
        redact: (s) => s,
      })
    })

    expect(chatDreamPrompt).toContain('provisionalObservations')
    expect(chatDreamPrompt).toContain('read-only')
    expect(chatDreamPrompt).not.toContain('promoteObservationId')

    let seenPrompt = ''
    await runChatRadarDream(db, {
      vault,
      now: () => baseNow,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt) {
          seenPrompt = prompt
          return JSON.stringify({ candidateUpserts: [], resolutions: [] })
        },
      },
    })

    expect(seenPrompt).not.toContain('promoteObservationId')
    const payload = JSON.parse(seenPrompt.slice(seenPrompt.lastIndexOf('\n') + 1)) as {
      provisionalObservations?: Array<Record<string, unknown>>
    }
    expect(payload.provisionalObservations).toHaveLength(1)
    const obsPayload = payload.provisionalObservations![0]!
    expect(obsPayload).toMatchObject({
      kind: 'response_style',
      bucket: 'user',
      draftFact: 'Prefers compact tables over bullet lists',
      scopeNote: 'Formatting preference',
      evidenceCount: 1,
      distinctSessionCount: 1,
    })
    expect('id' in obsPayload).toBe(false)
    expect('sourceMessageIds' in obsPayload).toBe(false)
    void mNew
  })

  it('creates linked chat_radar observation for !memoryEligible ongoing_fact without dropping, and updates + refreshes TTL on follow-up', async () => {
    const dir = tempDir('hch-radar-obs-link-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 10 * dayMs)

    const t1 = baseNow - 8 * dayMs
    const m1 = addHumanTurn(db, sessionId, 'Evaluating asg017/sqlite-vec for local vector search', t1 - hourMs)
    const events1: MemoryPipelineEvent[] = []
    let result1: RunChatRadarDreamResult | undefined

    await runChatRadarDream(db, {
      vault,
      now: () => t1,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => events1.push(e),
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'repo:asg017/sqlite-vec',
              title: 'asg017/sqlite-vec',
              anchor: 'Alert when v0.2 HNSW support ships',
              entityKind: 'repo',
              entityId: 'asg017/sqlite-vec',
              publicSearchQuery: 'asg017/sqlite-vec',
              basis: 'independent_recurring_interest',
              shouldSaveInterestMemory: true,
              memoryCategory: 'ongoing_fact',
              memoryFact: 'Evaluating asg017/sqlite-vec for local vector search',
              shouldTrackPublicWatch: true,
              evidenceMessageIds: [m1.id],
            }],
            resolutions: [],
          })
        },
      },
    }, { onResult: (r) => { result1 = r } })

    expect(readMemory(db).items).toEqual([])
    expect(ambientWatches(db, t1)).toEqual([])
    expect(events1.at(-1)?.drops?.memory_ineligible_unqualified_watch).toBeUndefined()
    expect(events1.at(-1)?.observationsProposed).toBe(1)
    expect(result1?.observationsProposed).toBe(1)

    const candsAfter1 = listActiveChatCandidates(db, t1)
    expect(candsAfter1).toHaveLength(1)
    const obsId = candsAfter1[0]!.linkedObservationId
    expect(obsId).toBeTruthy()

    const obsRow1 = db.prepare('SELECT * FROM memory_observations WHERE id = ?').get(obsId!) as {
      origin: string; kind: string; bucket: string; draft_fact: string; scope_note: string | null
      source_message_ids_json: string; status: string; expires_at_ms: number
    }
    expect(obsRow1).toMatchObject({
      origin: 'chat_radar',
      kind: 'ongoing_fact',
      bucket: 'memory',
      draft_fact: 'Evaluating asg017/sqlite-vec for local vector search',
      scope_note: 'Alert when v0.2 HNSW support ships',
      status: 'provisional',
      expires_at_ms: t1 + memoryObservationTtlMs,
    })
    expect(JSON.parse(obsRow1.source_message_ids_json)).toEqual([m1.id])

    // Episode 2 (30 mins later, still same episode -> still !qualifies / !memoryEligible -> updates linked observation & refreshes TTL)
    const t2 = t1 + 30 * 60_000
    const m2 = addHumanTurn(db, sessionId, 'Checking sqlite-vec quantization benchmarks too', t2 - 60_000)
    const events2: MemoryPipelineEvent[] = []

    await runChatRadarDream(db, {
      vault,
      now: () => t2,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => events2.push(e),
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'repo:asg017/sqlite-vec',
              mergeIntoCandidateId: candsAfter1[0]!.id,
              title: 'asg017/sqlite-vec',
              anchor: 'Alert on v0.2 HNSW and quantization',
              entityKind: 'repo',
              entityId: 'asg017/sqlite-vec',
              publicSearchQuery: 'asg017/sqlite-vec',
              basis: 'independent_recurring_interest',
              shouldSaveInterestMemory: true,
              memoryCategory: 'ongoing_fact',
              memoryFact: 'Evaluating sqlite-vec HNSW and quantization',
              shouldTrackPublicWatch: true,
              evidenceMessageIds: [m2.id],
            }],
            resolutions: [],
          })
        },
      },
    })

    expect(events2.at(-1)?.observationsCorroborated).toBe(1)
    expect(events2.at(-1)?.observationsProposed).toBeUndefined()
    expect(listActiveChatCandidates(db, t2)[0]!.linkedObservationId).toBe(obsId)

    const allRadarObs = db.prepare("SELECT * FROM memory_observations WHERE origin = 'chat_radar'").all() as Array<{
      id: string; draft_fact: string; scope_note: string | null; source_message_ids_json: string; expires_at_ms: number
    }>
    expect(allRadarObs).toHaveLength(1)
    expect(allRadarObs[0]!.id).toBe(obsId)
    expect(allRadarObs[0]!.draft_fact).toBe('Evaluating sqlite-vec HNSW and quantization')
    expect(allRadarObs[0]!.scope_note).toBe('Alert on v0.2 HNSW and quantization')
    expect(JSON.parse(allRadarObs[0]!.source_message_ids_json)).toEqual([m1.id, m2.id])
    expect(allRadarObs[0]!.expires_at_ms).toBe(t2 + memoryObservationTtlMs)
  })

  it('defers entire Radar Dream run with zero commit & zero watermark advance when verifyPendingRadarObservations fails closed', async () => {
    const dir = tempDir('hch-radar-obs-defer-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 5 * dayMs)

    // Seed an active forgotten guard so guard verification calls channel.infer
    const mSecret = addHumanTurn(db, sessionId, 'Private codename Nebula', baseNow - 4 * dayMs)
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'memory',
      category: 'ongoing_fact',
      content: 'Working on codename Nebula',
      sourceMessageIds: [mSecret.id],
    }], { snapshotRevision: memoryRevision(db), now: baseNow - 3 * dayMs, redact: (s) => s, author: { kind: 'reviewer', sessionId } })
    forgetMemoryItem(db, readMemory(db).items[0]!.id, baseNow - 2 * dayMs)
    db.prepare('UPDATE memory_review_watermarks SET radar_dreamed_through_seq = ? WHERE session_id = ?').run(mSecret.seq, sessionId)

    const mNew = addHumanTurn(db, sessionId, 'Testing astral-sh/ty type checker', baseNow - hourMs)
    const events: MemoryPipelineEvent[] = []
    let result: RunChatRadarDreamResult | undefined

    const outcome = await runChatRadarDream(db, {
      vault,
      now: () => baseNow,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => events.push(e),
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('CHAT_RADAR_DREAM')) {
            return JSON.stringify({
              candidateUpserts: [{
                topicKey: 'repo:astral-sh/ty',
                title: 'astral-sh/ty',
                anchor: 'Alert on initial ty release',
                entityKind: 'repo',
                entityId: 'astral-sh/ty',
                publicSearchQuery: 'astral-sh/ty',
                basis: 'independent_recurring_interest',
                shouldSaveInterestMemory: true,
                memoryCategory: 'ongoing_fact',
                memoryFact: 'Evaluating astral-sh/ty Python type checker',
                shouldTrackPublicWatch: true,
                evidenceMessageIds: [mNew.id],
              }],
              resolutions: [],
            })
          }
          // Guard check fails on the pendingObservation verification step!
          const parsed = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1)) as { candidates: Array<{ content: string }> }
          if (parsed.candidates.some((c) => c.content.includes('Evaluating astral-sh/ty'))) {
            return 'not-valid-guard-json'
          }
          return JSON.stringify({ results: parsed.candidates.map((_, index) => ({ index, matchedGuardIds: [] })) })
        },
      },
    }, { onResult: (r) => { result = r } })

    expect(outcome).toBe('deferred')
    expect(result?.stopReason).toBe('deferred')
    expect(events.at(-1)).toMatchObject({
      stage: 'chat_radar_dream',
      outcome: 'deferred',
      reason: 'invalid_reply',
      stopReason: 'deferred',
    })
    expect(db.prepare('SELECT count(*) AS cnt FROM memory_observations').get()).toEqual({ cnt: 0 })
    expect(db.prepare('SELECT count(*) AS cnt FROM chat_interest_candidates').get()).toEqual({ cnt: 0 })
    const wm = db.prepare('SELECT radar_dreamed_through_seq FROM memory_review_watermarks WHERE session_id = ?')
      .get(sessionId) as { radar_dreamed_through_seq: number }
    expect(wm.radar_dreamed_through_seq).toBe(mSecret.seq)
  })

  it('enforces chat_radar <= 12 quota independently of review/dream <= 20 and clears evicted candidate links', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 10 * dayMs)
    const msgs = Array.from({ length: 13 }, (_, i) =>
      addHumanTurn(db, sessionId, `Topic ${i} discussion`, baseNow - 5 * dayMs + i * 1000))

    // Fill review_dream pool to 20
    transaction(db, () => {
      applyObservationCommitOps(db, {
        ops: Array.from({ length: maxMemoryReviewDreamObservations }, (_, i) => ({
          op: 'propose' as const,
          opId: `rd-${i}`,
          origin: (i % 2 === 0 ? 'review' : 'dream') as 'review' | 'dream',
          kind: 'preference' as const,
          bucket: 'user' as const,
          draftFact: `Review/Dream preference ${i}`,
          scopeNote: null,
          sourceMessageIds: [msgs[0]!.id],
          rawSourceMessageIds: [msgs[0]!.id],
        })),
        dispositions: [],
        visibleObservationIds: new Set(),
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - 2 * dayMs,
        redact: (s) => s,
      })
    })

    const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!
    // Seed 12 chat_radar candidates + observations at ascending timestamps
    for (let i = 0; i < maxChatRadarObservations; i++) {
      const res = commitChatRadarDream(db, {
        chatGrantGeneration: grant.grantGeneration,
        forgetRevision: 0,
        decisionRevision: readChatRadarDecisionRevision(db),
        memoryRevision: memoryRevision(db),
        groups: [{
          sessionId,
          title: null,
          cwd: null,
          fromSeq: 0,
          toSeq: 0,
          messages: [{
            id: msgs[i]!.id,
            seq: msgs[i]!.seq,
            createdAtMs: baseNow - 2 * dayMs + i * 1000,
            date: '2026-12-16',
            episodeKey: `${sessionId}:2026-12-16:0`,
            human: msgs[i]!.text,
            precedingAssistant: '',
            replyAssistant: '',
          }],
        }],
      }, {
        candidates: [{
          topicKey: `topic:radar-quota-${i}`,
          title: `Radar Quota ${i}`,
          anchor: `Anchor ${i}`,
          entityKind: 'topic',
          entityId: `quota-${i}`,
          publicSearchQuery: `quota ${i}`,
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [msgs[i]!.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: true,
          pendingObservation: {
            kind: 'ongoing_fact',
            bucket: 'memory',
            draftFact: `Radar fact ${i}`,
            scopeNote: `Anchor ${i}`,
          },
        }],
        memoryEdits: [],
        resolutions: [],
        now: baseNow - 2 * dayMs + i * 1000,
        redact: (s) => s,
      })
      expect(res.status).toBe('committed')
    }

    const oldestCandBefore = db.prepare("SELECT id, linked_observation_id FROM chat_interest_candidates WHERE topic_key = 'topic:radar-quota-0'")
      .get() as { id: string; linked_observation_id: string }
    const evictedObsId = oldestCandBefore.linked_observation_id

    // Add 13th chat_radar observation -> must evict ONLY the oldest chat_radar row (leaving 20 review/dream intact!)
    const res13 = commitChatRadarDream(db, {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
      memoryRevision: memoryRevision(db),
      groups: [{
        sessionId,
        title: null,
        cwd: null,
        fromSeq: 0,
        toSeq: 0,
        messages: [{
          id: msgs[12]!.id,
          seq: msgs[12]!.seq,
          createdAtMs: baseNow,
          date: '2026-12-18',
          episodeKey: `${sessionId}:2026-12-18:0`,
          human: msgs[12]!.text,
          precedingAssistant: '',
          replyAssistant: '',
        }],
      }],
    }, {
      candidates: [{
        topicKey: 'topic:radar-quota-12',
        title: 'Radar Quota 12',
        anchor: 'Anchor 12',
        entityKind: 'topic',
        entityId: 'quota-12',
        publicSearchQuery: 'quota 12',
        basis: 'independent_recurring_interest',
        evidenceMessageIds: [msgs[12]!.id],
        shouldSaveInterestMemory: true,
        shouldTrackPublicWatch: true,
        pendingObservation: {
          kind: 'ongoing_fact',
          bucket: 'memory',
          draftFact: 'Radar fact 12',
          scopeNote: 'Anchor 12',
        },
      }],
      memoryEdits: [],
      resolutions: [],
      now: baseNow,
      redact: (s) => s,
    })
    expect(res13.status).toBe('committed')

    const counts = db.prepare(`
      SELECT origin, count(*) AS cnt FROM memory_observations WHERE status = 'provisional' GROUP BY origin
    `).all() as Array<{ origin: string; cnt: number }>
    const countMap = new Map(counts.map((c) => [c.origin, Number(c.cnt)]))
    expect(countMap.get('chat_radar')).toBe(maxChatRadarObservations)
    expect((countMap.get('review') ?? 0) + (countMap.get('dream') ?? 0)).toBe(maxMemoryReviewDreamObservations)

    const evictedObsRow = db.prepare('SELECT status, draft_fact, scope_note, source_message_ids_json FROM memory_observations WHERE id = ?')
      .get(evictedObsId) as { status: string; draft_fact: string; scope_note: string | null; source_message_ids_json: string }
    expect(evictedObsRow).toEqual({
      status: 'expired',
      draft_fact: '',
      scope_note: null,
      source_message_ids_json: '[]',
    })
    const oldestCandAfter = db.prepare('SELECT linked_observation_id FROM chat_interest_candidates WHERE id = ?')
      .get(oldestCandBefore.id) as { linked_observation_id: string | null }
    expect(oldestCandAfter.linked_observation_id).toBeNull()
  })

  it('maintains exact linkedObservationId across same-batch updates (P1 #2), never re-attaches evicted obs, and guards mid-flight drift (P0 #3)', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 5 * dayMs)
    const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!
    const m0 = addHumanTurn(db, sessionId, 'Batch message 0', baseNow - 2 * dayMs)
    const m1 = addHumanTurn(db, sessionId, 'Batch message 1', baseNow - 2 * dayMs + 1000)

    // 1. P1 #2: Two items for the SAME candidate in one batch -> updates single linked observation without duplication
    const batch1 = commitChatRadarDream(db, {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
      memoryRevision: memoryRevision(db),
      groups: collectChatDreamCorpus(db, baseNow),
    }, {
      candidates: [
        {
          topicKey: 'topic:same-batch-obs',
          title: 'Same Batch Obs',
          anchor: 'Anchor 1',
          entityKind: 'topic',
          entityId: 'same-batch',
          publicSearchQuery: 'same batch',
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [m0.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: true,
          expectedLinkedObservation: null,
          pendingObservation: { kind: 'ongoing_fact', bucket: 'memory', draftFact: 'First fact', scopeNote: 'Anchor 1' },
        },
        {
          topicKey: 'topic:same-batch-obs',
          title: 'Same Batch Obs',
          anchor: 'Anchor 2',
          entityKind: 'topic',
          entityId: 'same-batch',
          publicSearchQuery: 'same batch',
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [m1.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: true,
          expectedLinkedObservation: null,
          pendingObservation: { kind: 'ongoing_fact', bucket: 'memory', draftFact: 'Updated fact', scopeNote: 'Anchor 2' },
        },
      ],
      memoryEdits: [],
      resolutions: [],
      now: baseNow - hourMs,
      redact: (s) => s,
    })
    expect(batch1.status).toBe('committed')
    expect(batch1.observationsProposed).toBe(1)
    expect(batch1.observationsCorroborated).toBe(1)
    const candRow1 = listActiveChatCandidates(db, baseNow)[0]!
    expect(candRow1.linkedObservationId).toBeTruthy()
    const obsCount1 = Number(db.prepare("SELECT count(*) AS cnt FROM memory_observations WHERE status = 'provisional'").get()?.cnt)
    expect(obsCount1).toBe(1)

    // 2. P0 #3: If expectedLinkedObservation draftFact drifted concurrently, do NOT merge unverified text
    const m2 = addHumanTurn(db, sessionId, 'Batch message 2', baseNow - 45 * 60_000)
    const driftRes = commitChatRadarDream(db, {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
      memoryRevision: memoryRevision(db),
      groups: collectChatDreamCorpus(db, baseNow),
    }, {
      candidates: [{
        topicKey: 'topic:same-batch-obs',
        title: 'Same Batch Obs',
        anchor: 'Anchor 3',
        entityKind: 'topic',
        entityId: 'same-batch',
        publicSearchQuery: 'same batch',
        basis: 'independent_recurring_interest',
        evidenceMessageIds: [m2.id],
        shouldSaveInterestMemory: true,
        shouldTrackPublicWatch: true,
        expectedLinkedObservation: {
          id: candRow1.linkedObservationId!,
          draftFact: 'Stale unverified snapshot fact',
          scopeNote: 'Anchor 2',
        },
        pendingObservation: { kind: 'ongoing_fact', bucket: 'memory', draftFact: 'Should not overwrite drifted obs', scopeNote: 'Anchor 3' },
      }],
      memoryEdits: [],
      resolutions: [],
      now: baseNow - 30 * 60_000,
      redact: (s) => s,
    })
    expect(driftRes.observationsCorroborated).toBe(0)
    expect(driftRes.observationsProposed).toBe(0)
    const obsAfterDrift = db.prepare('SELECT draft_fact FROM memory_observations WHERE id = ?')
      .get(candRow1.linkedObservationId!) as { draft_fact: string }
    expect(obsAfterDrift.draft_fact).toBe('Updated fact')

    // 3. P1 #2 eviction in same batch: op:0..11 push out candRow1's obs, then op:12 updates candRow1 without pendingObservation -> must NOT re-attach evicted obs!
    const evictMsgs = Array.from({ length: maxChatRadarObservations + 1 }, (_, i) =>
      addHumanTurn(db, sessionId, `Evict message ${i}`, baseNow - 20 * 60_000 + i * 1000))
    const evictionBatch = commitChatRadarDream(db, {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
      memoryRevision: memoryRevision(db),
      groups: collectChatDreamCorpus(db, baseNow),
    }, {
      candidates: [
        ...Array.from({ length: maxChatRadarObservations }, (_, i) => ({
          topicKey: `topic:evict-filler-${i}`,
          title: `Filler ${i}`,
          anchor: `Filler anchor ${i}`,
          entityKind: 'topic',
          entityId: `filler-${i}`,
          publicSearchQuery: `filler ${i}`,
          basis: 'independent_recurring_interest' as const,
          evidenceMessageIds: [evictMsgs[i]!.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: true,
          pendingObservation: { kind: 'ongoing_fact' as const, bucket: 'memory' as const, draftFact: `Filler fact ${i}`, scopeNote: null },
        })),
        {
          topicKey: 'topic:same-batch-obs',
          title: 'Same Batch Obs Touched Later',
          anchor: 'Anchor final',
          entityKind: 'topic',
          entityId: 'same-batch',
          publicSearchQuery: 'same batch',
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [evictMsgs[maxChatRadarObservations]!.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: false,
        },
      ],
      memoryEdits: [],
      resolutions: [],
      now: baseNow,
      redact: (s) => s,
    })
    expect(evictionBatch.status).toBe('committed')
    const candAfterEviction = db.prepare("SELECT linked_observation_id FROM chat_interest_candidates WHERE topic_key = 'topic:same-batch-obs'")
      .get() as { linked_observation_id: string | null }
    expect(candAfterEviction.linked_observation_id).toBeNull()
  })

  it('preserves full >8 sourceMessageIds from linked observation upon Dream 2 promotion, marks promoted, erases plaintext, and clears candidate link', async () => {
    const dir = tempDir('hch-radar-obs-promote-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 12 * dayMs)

    const ep1Time = baseNow - 9 * dayMs
    const ep1MsgsPart1 = Array.from({ length: 6 }, (_, i) =>
      addHumanTurn(db, sessionId, `Studying duckdb-wasm internals step ${i}`, ep1Time + i * 60_000))

    // Run 1: first 6 messages in ep1 (!qualifies for independent_recurring_interest because single episode)
    await runChatRadarDream(db, {
      vault,
      now: () => ep1Time + 10 * 60_000,
      shutdown: new AbortController().signal,
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'repo:duckdb/duckdb-wasm',
              title: 'duckdb/duckdb-wasm',
              anchor: 'Alert on stable release',
              entityKind: 'repo',
              entityId: 'duckdb/duckdb-wasm',
              publicSearchQuery: 'duckdb/duckdb-wasm',
              basis: 'independent_recurring_interest',
              shouldSaveInterestMemory: true,
              memoryCategory: 'ongoing_fact',
              memoryFact: 'Evaluating duckdb/duckdb-wasm for browser analytics',
              shouldTrackPublicWatch: true,
              evidenceMessageIds: ep1MsgsPart1.map((m) => m.id),
            }],
            resolutions: [],
          })
        },
      },
    })

    // Run 2: add messages 7..9 in the same episode (total 9 sources > chatMaxEvidencePerCandidate = 8!)
    const ep1MsgsPart2 = Array.from({ length: 3 }, (_, i) =>
      addHumanTurn(db, sessionId, `Studying duckdb-wasm internals step ${i + 6}`, ep1Time + (i + 6) * 60_000))
    const ep1Msgs = [...ep1MsgsPart1, ...ep1MsgsPart2]
    await runChatRadarDream(db, {
      vault,
      now: () => ep1Time + 20 * 60_000,
      shutdown: new AbortController().signal,
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'repo:duckdb/duckdb-wasm',
              title: 'duckdb/duckdb-wasm',
              anchor: 'Alert on stable release',
              entityKind: 'repo',
              entityId: 'duckdb/duckdb-wasm',
              publicSearchQuery: 'duckdb/duckdb-wasm',
              basis: 'independent_recurring_interest',
              shouldSaveInterestMemory: true,
              memoryCategory: 'ongoing_fact',
              memoryFact: 'Evaluating duckdb/duckdb-wasm for browser analytics',
              shouldTrackPublicWatch: true,
              evidenceMessageIds: ep1MsgsPart2.map((m) => m.id),
            }],
            resolutions: [],
          })
        },
      },
    })

    const candBeforePromote = listVisibleChatCandidatesForDream(db, ep1Time + 20 * 60_000)[0]!
    const linkedObsId = candBeforePromote.linkedObservationId!
    expect(linkedObsId).toBeTruthy()
    const obsBefore = db.prepare('SELECT source_message_ids_json FROM memory_observations WHERE id = ?')
      .get(linkedObsId) as { source_message_ids_json: string }
    expect(JSON.parse(obsBefore.source_message_ids_json)).toHaveLength(9)

    // Day 9 (baseNow): new episode -> independent_recurring_interest qualifies -> promotes BOTH watch & memory with ALL 10 sources!
    const mDay9 = addHumanTurn(db, sessionId, 'Following up on duckdb/duckdb-wasm release again', baseNow - hourMs)
    const events: MemoryPipelineEvent[] = []
    let result: RunChatRadarDreamResult | undefined

    await runChatRadarDream(db, {
      vault,
      now: () => baseNow,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => events.push(e),
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'repo:duckdb/duckdb-wasm',
              mergeIntoCandidateId: candBeforePromote.id,
              title: 'duckdb/duckdb-wasm',
              anchor: 'Alert on stable release',
              entityKind: 'repo',
              entityId: 'duckdb/duckdb-wasm',
              publicSearchQuery: 'duckdb/duckdb-wasm',
              basis: 'independent_recurring_interest',
              shouldSaveInterestMemory: true,
              memoryOp: 'add',
              memoryCategory: 'ongoing_fact',
              memoryFact: 'Evaluating duckdb/duckdb-wasm for browser analytics',
              shouldTrackPublicWatch: true,
              evidenceMessageIds: [mDay9.id],
            }],
            resolutions: [],
          })
        },
      },
    }, { onResult: (r) => { result = r } })

    const memories = readMemory(db).items
    expect(memories).toHaveLength(1)
    const promotedItem = memories[0]!
    const itemSources = (db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ?')
      .all(promotedItem.id) as Array<{ message_id: string }>).map((r) => r.message_id)
    expect(itemSources).toHaveLength(10)
    for (const m of [...ep1Msgs, mDay9]) {
      expect(itemSources).toContain(m.id)
    }

    const obsAfter = db.prepare('SELECT * FROM memory_observations WHERE id = ?').get(linkedObsId) as {
      status: string; promoted_item_id: string | null; draft_fact: string; scope_note: string | null; source_message_ids_json: string
    }
    expect(obsAfter).toMatchObject({
      status: 'promoted',
      promoted_item_id: promotedItem.id,
      draft_fact: '',
      scope_note: null,
      source_message_ids_json: '[]',
    })
    const candAfter = db.prepare('SELECT linked_observation_id, status FROM chat_interest_candidates WHERE id = ?')
      .get(candBeforePromote.id) as { linked_observation_id: string | null; status: string }
    expect(candAfter.linked_observation_id).toBeNull()
    expect(candAfter.status).toBe('promoted_watch')
    expect(events.at(-1)?.observationsPromoted).toBe(1)
    expect(result?.observationsPromoted).toBe(1)
  })

  it('Track 2a polish: does not create a fallback watch when existing_watch_reinforcement target was evicted earlier in the same batch', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 10 * dayMs)
    const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    // Seed chatInferredWatchLimit (5) inferred watches; watch 0 is oldest and will be evicted by op:0
    const watchIds: string[] = []
    for (let i = 0; i < chatInferredWatchLimit; i++) {
      const evAt = baseNow - (10 - i) * dayMs
      const created = createAmbientWatch(db, grant, {
        title: `Old Watch ${i}`,
        ...planPublicSearch('topic', `old watch query ${i}`)!,
      }, evAt)
      db.prepare("UPDATE watch_items SET origin = 'chat_dream', last_evidence_at_ms = ? WHERE id = ?")
        .run(evAt, created.watch!.id)
      watchIds.push(created.watch!.id)
    }
    const evictedTargetId = watchIds[0]!

    const mNew = addHumanTurn(db, sessionId, 'Track new hot project', baseNow - hourMs)
    const mReinforce = addHumanTurn(db, sessionId, 'Also check old watch 0 again', baseNow - 30 * 60_000)

    const res = commitChatRadarDream(db, {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
      memoryRevision: memoryRevision(db),
      groups: collectChatDreamCorpus(db, baseNow),
    }, {
      candidates: [
        {
          topicKey: 'topic:new-hot-project',
          title: 'New Hot Project',
          anchor: 'Alert on v1',
          entityKind: 'topic',
          entityId: 'new-hot-project',
          publicSearchQuery: 'new hot project',
          basis: 'fast_unresolved_issue',
          evidenceMessageIds: [mNew.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: true,
          watchPlan: {
            ...planPublicSearch('topic', 'new hot project')!,
            kind: 'unanswered_question',
            title: 'New Hot Project',
            userContextAnchor: 'Alert on v1',
          },
        },
        {
          topicKey: 'topic:reinforce-evicted-watch',
          title: 'Old Watch 0 Reinforce',
          anchor: 'Should not create new watch after eviction',
          entityKind: 'topic',
          entityId: 'old watch query 0',
          publicSearchQuery: 'old watch query 0',
          basis: 'existing_watch_reinforcement',
          evidenceMessageIds: [mReinforce.id],
          shouldSaveInterestMemory: false,
          shouldTrackPublicWatch: true,
          watchPlan: {
            ...planPublicSearch('topic', 'old watch query 0')!,
            kind: 'unanswered_question',
            title: 'Old Watch 0',
            userContextAnchor: 'Reinforce',
            mergeIntoWatchId: evictedTargetId,
          },
        },
      ],
      memoryEdits: [],
      resolutions: [],
      now: baseNow,
      redact: (s) => s,
    })

    expect(res.status).toBe('committed')
    expect(res.watchesCreated).toBe(1)
    expect(res.watchesMerged).toBe(0)
    const activeWatches = ambientWatches(db, baseNow)
    expect(activeWatches).toHaveLength(chatInferredWatchLimit)
    expect(activeWatches.some((w) => w.id === evictedTargetId)).toBe(false)
    expect(activeWatches.some((w) => w.title === 'Old Watch 0')).toBe(false)
    expect(activeWatches.some((w) => w.title === 'New Hot Project')).toBe(true)
  })

  it('P1 #1: cancels BOTH formal memory write and observation promotion when linked observation drifts or expires mid-flight before commit', async () => {
    const dir = tempDir('hch-radar-p1-1-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 10 * dayMs)

    const t1 = baseNow - 8 * dayMs
    const m1 = addHumanTurn(db, sessionId, 'Evaluating LanceDB for local vector storage', t1 - hourMs)
    await runChatRadarDream(db, {
      vault,
      now: () => t1,
      shutdown: new AbortController().signal,
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'repo:lancedb/lancedb',
              title: 'lancedb/lancedb',
              anchor: 'Alert on stable release',
              entityKind: 'repo',
              entityId: 'lancedb/lancedb',
              publicSearchQuery: 'lancedb/lancedb',
              basis: 'independent_recurring_interest',
              shouldSaveInterestMemory: true,
              memoryCategory: 'ongoing_fact',
              memoryFact: 'Evaluating lancedb/lancedb for local vector storage',
              shouldTrackPublicWatch: true,
              evidenceMessageIds: [m1.id],
            }],
            resolutions: [],
          })
        },
      },
    })

    const cand = listActiveChatCandidates(db, t1)[0]!
    const obsId = cand.linkedObservationId!
    expect(obsId).toBeTruthy()

    const m2 = addHumanTurn(db, sessionId, 'Checking lancedb/lancedb Python bindings again', baseNow - hourMs)
    const events: MemoryPipelineEvent[] = []
    await runChatRadarDream(db, {
      vault,
      now: () => baseNow,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => events.push(e),
      channel: {
        async infer() {
          // Simulate concurrent observation draft drift between snapshot capture and commit without bumping forgetRevision
          db.prepare("UPDATE memory_observations SET draft_fact = 'Drifted concurrently mid-flight' WHERE id = ?").run(obsId)
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'repo:lancedb/lancedb',
              mergeIntoCandidateId: cand.id,
              title: 'lancedb/lancedb',
              anchor: 'Alert on stable release',
              entityKind: 'repo',
              entityId: 'lancedb/lancedb',
              publicSearchQuery: 'lancedb/lancedb',
              basis: 'independent_recurring_interest',
              shouldSaveInterestMemory: true,
              memoryOp: 'add',
              memoryCategory: 'ongoing_fact',
              memoryFact: 'Evaluating lancedb/lancedb for local vector storage',
              shouldTrackPublicWatch: true,
              evidenceMessageIds: [m2.id],
            }],
            resolutions: [],
          })
        },
      },
    })

    // Both formal memory write and observation promotion MUST be cancelled
    expect(readMemory(db).items).toEqual([])
    expect(events.at(-1)?.memoriesApplied).toBe(0)
    expect(events.at(-1)?.observationsPromoted).toBeUndefined()
    const obsRow = db.prepare('SELECT status, draft_fact FROM memory_observations WHERE id = ?')
      .get(obsId) as { status: string; draft_fact: string }
    expect(obsRow).toEqual({ status: 'provisional', draft_fact: 'Drifted concurrently mid-flight' })
    const candRow = db.prepare('SELECT linked_observation_id FROM chat_interest_candidates WHERE id = ?')
      .get(cand.id) as { linked_observation_id: string | null }
    expect(candRow.linked_observation_id).toBe(obsId)
  })

  it('P1 #2: merges ALL historical observation + candidate + incoming sources in-tx when an off-snapshot candidate (>24) promotes by topicKey', async () => {
    const dir = tempDir('hch-radar-p1-2-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 15 * dayMs)
    const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    // Seed off-snapshot candidate with 9 historical sources in a linked observation
    const tOld = baseNow - 10 * dayMs
    const histMsgs = Array.from({ length: 9 }, (_, i) =>
      addHumanTurn(db, sessionId, `Off-snapshot historical turn ${i}`, tOld + i * 60_000))
    const seedRes = commitChatRadarDream(db, {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
      memoryRevision: memoryRevision(db),
      groups: collectChatDreamCorpus(db, tOld + 10 * 60_000),
    }, {
      candidates: [{
        topicKey: 'repo:apache/iceberg',
        title: 'apache/iceberg',
        anchor: 'Alert on v2 spec updates',
        entityKind: 'repo',
        entityId: 'apache/iceberg',
        publicSearchQuery: 'apache/iceberg',
        basis: 'independent_recurring_interest',
        evidenceMessageIds: histMsgs.map((m) => m.id),
        shouldSaveInterestMemory: true,
        shouldTrackPublicWatch: true,
        pendingObservation: {
          kind: 'ongoing_fact',
          bucket: 'memory',
          draftFact: 'Evaluating apache/iceberg table format',
          scopeNote: 'Alert on v2 spec updates',
        },
      }],
      memoryEdits: [],
      resolutions: [],
      now: tOld + 10 * 60_000,
      redact: (s) => s,
    })
    expect(seedRes.observationsProposed).toBe(1)

    const offCandRow = db.prepare("SELECT id, linked_observation_id FROM chat_interest_candidates WHERE topic_key = 'repo:apache/iceberg'")
      .get() as { id: string; linked_observation_id: string }

    // Seed 25 newer active candidates so repo:apache/iceberg drops outside top-24 visible snapshot
    for (let i = 0; i < 25; i++) {
      const ts = baseNow - 5 * dayMs + i * 1000
      db.prepare(`
        INSERT INTO chat_interest_candidates (
          id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
          evidence_message_ids_json, episode_keys_json, merged_topic_hashes_json,
          first_evidence_at_ms, last_evidence_at_ms, expires_at_ms,
          guard_checked_forget_revision, status, updated_at_ms
        ) VALUES (?, ?, ?, ?, 'topic', NULL, NULL, '[]', '[]', '[]', ?, ?, ?, 0, 'active', ?)
      `).run(randomUUID(), `topic:newer-filler-${i}`, `Newer ${i}`, `Anchor ${i}`, ts, ts, baseNow + 30 * dayMs, ts)
    }
    expect(listVisibleChatCandidatesForDream(db, baseNow).some((c) => c.id === offCandRow.id)).toBe(false)

    // Now promote off-snapshot candidate by topicKey (no mergeIntoCandidateId) with 1 new message -> must merge all 10 sources!
    const mNew = addHumanTurn(db, sessionId, 'Please track apache/iceberg releases going forward', baseNow - hourMs)
    const events: MemoryPipelineEvent[] = []
    await runChatRadarDream(db, {
      vault,
      now: () => baseNow,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => events.push(e),
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'repo:apache/iceberg',
              title: 'apache/iceberg',
              anchor: 'Alert on v2 spec updates',
              entityKind: 'repo',
              entityId: 'apache/iceberg',
              publicSearchQuery: 'apache/iceberg',
              basis: 'explicit_tracking_request',
              shouldSaveInterestMemory: true,
              memoryOp: 'add',
              memoryCategory: 'ongoing_fact',
              memoryFact: 'Evaluating apache/iceberg table format',
              shouldTrackPublicWatch: true,
              evidenceMessageIds: [mNew.id],
            }],
            resolutions: [],
          })
        },
      },
    })

    const mems = readMemory(db).items
    expect(mems).toHaveLength(1)
    const sourceIds = (db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ?')
      .all(mems[0]!.id) as Array<{ message_id: string }>).map((r) => r.message_id)
    expect(sourceIds).toHaveLength(10)
    for (const m of [...histMsgs, mNew]) {
      expect(sourceIds).toContain(m.id)
    }
    const obsAfter = db.prepare('SELECT status, promoted_item_id, draft_fact FROM memory_observations WHERE id = ?')
      .get(offCandRow.linked_observation_id) as { status: string; promoted_item_id: string | null; draft_fact: string }
    expect(obsAfter).toEqual({ status: 'promoted', promoted_item_id: mems[0]!.id, draft_fact: '' })
    const candAfter = db.prepare('SELECT linked_observation_id FROM chat_interest_candidates WHERE id = ?')
      .get(offCandRow.id) as { linked_observation_id: string | null }
    expect(candAfter.linked_observation_id).toBeNull()
    expect(events.at(-1)?.observationsPromoted).toBe(1)
  })

  it('P1 #3: cross-bucket user preference write on a candidate with linked memory observation leaves the memory observation provisional & linked', async () => {
    const dir = tempDir('hch-radar-p1-3-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 10 * dayMs)

    const t1 = baseNow - 8 * dayMs
    const m1 = addHumanTurn(db, sessionId, 'Evaluating pola-rs/polars for ETL pipelines', t1 - hourMs)
    await runChatRadarDream(db, {
      vault,
      now: () => t1,
      shutdown: new AbortController().signal,
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'repo:pola-rs/polars',
              title: 'pola-rs/polars',
              anchor: 'Alert on 2.0 release',
              entityKind: 'repo',
              entityId: 'pola-rs/polars',
              publicSearchQuery: 'pola-rs/polars',
              basis: 'independent_recurring_interest',
              shouldSaveInterestMemory: true,
              memoryCategory: 'ongoing_fact',
              memoryFact: 'Evaluating pola-rs/polars for ETL pipelines',
              shouldTrackPublicWatch: true,
              evidenceMessageIds: [m1.id],
            }],
            resolutions: [],
          })
        },
      },
    })

    const cand = listActiveChatCandidates(db, t1)[0]!
    const linkedObsId = cand.linkedObservationId!
    expect(linkedObsId).toBeTruthy()

    // Add an observation-only source mObsExtra directly onto the linked memory observation
    const mObsExtra = addHumanTurn(db, sessionId, 'Also testing polars lazy API in a side note', t1 + 5 * 60_000)
    transaction(db, () => {
      applyObservationCommitOps(db, {
        ops: [{
          op: 'corroborate',
          opId: 'corr-extra',
          observationId: linkedObsId,
          sourceMessageIds: [mObsExtra.id],
          rawSourceMessageIds: [mObsExtra.id],
        }],
        dispositions: [],
        visibleObservationIds: new Set([linkedObsId]),
        snapshotForgetRevision: 0,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: t1 + 6 * 60_000,
        redact: (s) => s,
      })
    })
    db.prepare('UPDATE memory_review_watermarks SET radar_dreamed_through_seq = ? WHERE session_id = ?').run(mObsExtra.seq, sessionId)

    // Dream 2 writes a 'user' bucket preference on the same candidate -> must NOT merge or consume the 'memory' observation!
    const m2 = addHumanTurn(db, sessionId, 'I strongly prefer Rust-based dataframe tools over pandas', baseNow - hourMs)
    const events: MemoryPipelineEvent[] = []
    await runChatRadarDream(db, {
      vault,
      now: () => baseNow,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => events.push(e),
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'repo:pola-rs/polars',
              mergeIntoCandidateId: cand.id,
              title: 'pola-rs/polars',
              anchor: 'Alert on 2.0 release',
              entityKind: 'repo',
              entityId: 'pola-rs/polars',
              publicSearchQuery: 'pola-rs/polars',
              basis: 'independent_recurring_interest',
              shouldSaveInterestMemory: true,
              memoryOp: 'add',
              memoryBucket: 'user',
              memoryCategory: 'preference',
              memoryFact: 'Prefers Rust-based dataframe tools over pandas',
              shouldTrackPublicWatch: true,
              evidenceMessageIds: [m2.id],
            }],
            resolutions: [],
          })
        },
      },
    })

    const mems = readMemory(db).items
    expect(mems).toHaveLength(1)
    expect(mems[0]!.category).toBe('preference')
    expect(events.at(-1)?.observationsPromoted).toBeUndefined()

    const prefSources = (db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ?')
      .all(mems[0]!.id) as Array<{ message_id: string }>).map((r) => r.message_id)
    expect(prefSources).not.toContain(mObsExtra.id)
    expect(prefSources.sort()).toEqual([m1.id, m2.id].sort())

    const obsAfter = db.prepare('SELECT status, draft_fact FROM memory_observations WHERE id = ?')
      .get(linkedObsId) as { status: string; draft_fact: string }
    expect(obsAfter).toEqual({
      status: 'provisional',
      draft_fact: 'Evaluating pola-rs/polars for ETL pipelines',
    })
    const candAfter = db.prepare('SELECT linked_observation_id FROM chat_interest_candidates WHERE id = ?')
      .get(cand.id) as { linked_observation_id: string | null }
    expect(candAfter.linked_observation_id).toBe(linkedObsId)
  })

  it('P1 #4: tied-timestamp quota eviction runs after batch commits, protects newly upserted observations, and leaves zero dangling links', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 5 * dayMs)
    const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!
    const msgs = Array.from({ length: maxChatRadarObservations + 1 }, (_, i) =>
      addHumanTurn(db, sessionId, `Tied ts message ${i}`, baseNow - hourMs + i * 1000))

    // Seed 12 existing chat_radar observations ALL at exact same timestamp baseNow
    for (let i = 0; i < maxChatRadarObservations; i++) {
      const res = commitChatRadarDream(db, {
        chatGrantGeneration: grant.grantGeneration,
        forgetRevision: 0,
        decisionRevision: readChatRadarDecisionRevision(db),
        memoryRevision: memoryRevision(db),
        groups: [{
          sessionId,
          title: null,
          cwd: null,
          fromSeq: 0,
          toSeq: 0,
          messages: [{
            id: msgs[i]!.id,
            seq: msgs[i]!.seq,
            createdAtMs: baseNow - hourMs + i * 1000,
            date: '2026-12-18',
            episodeKey: `${sessionId}:2026-12-18:0`,
            human: msgs[i]!.text,
            precedingAssistant: '',
            replyAssistant: '',
          }],
        }],
      }, {
        candidates: [{
          topicKey: `topic:tied-${i}`,
          title: `Tied ${i}`,
          anchor: `Anchor ${i}`,
          entityKind: 'topic',
          entityId: `tied-${i}`,
          publicSearchQuery: `tied ${i}`,
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [msgs[i]!.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: true,
          pendingObservation: { kind: 'ongoing_fact', bucket: 'memory', draftFact: `Tied fact ${i}`, scopeNote: null },
        }],
        memoryEdits: [],
        resolutions: [],
        now: baseNow,
        redact: (s) => s,
      })
      expect(res.status).toBe('committed')
    }

    // Upsert a 13th chat_radar observation at the exact same timestamp baseNow (with an ID guaranteed > or < existing UUIDs randomly!)
    const res13 = commitChatRadarDream(db, {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
      memoryRevision: memoryRevision(db),
      groups: collectChatDreamCorpus(db, baseNow),
    }, {
      candidates: [{
        topicKey: 'topic:tied-new-13',
        title: 'Tied New 13',
        anchor: 'Anchor 13',
        entityKind: 'topic',
        entityId: 'tied-13',
        publicSearchQuery: 'tied 13',
        basis: 'independent_recurring_interest',
        evidenceMessageIds: [msgs[maxChatRadarObservations]!.id],
        shouldSaveInterestMemory: true,
        shouldTrackPublicWatch: true,
        pendingObservation: { kind: 'ongoing_fact', bucket: 'memory', draftFact: 'Tied fact 13', scopeNote: null },
      }],
      memoryEdits: [],
      resolutions: [],
      now: baseNow,
      redact: (s) => s,
    })
    expect(res13.status).toBe('committed')

    const activeCount = Number(db.prepare("SELECT count(*) AS cnt FROM memory_observations WHERE status = 'provisional' AND origin = 'chat_radar'").get()?.cnt)
    expect(activeCount).toBe(maxChatRadarObservations)

    // Newly upserted observation MUST remain provisional and linked (never evicted on tie!)
    const newCand = db.prepare("SELECT linked_observation_id FROM chat_interest_candidates WHERE topic_key = 'topic:tied-new-13'")
      .get() as { linked_observation_id: string | null }
    expect(newCand.linked_observation_id).toBeTruthy()
    const newObs = db.prepare('SELECT status, draft_fact FROM memory_observations WHERE id = ?')
      .get(newCand.linked_observation_id!) as { status: string; draft_fact: string }
    expect(newObs).toEqual({ status: 'provisional', draft_fact: 'Tied fact 13' })

    // Zero terminal observations may retain a non-null linked_observation_id
    const dangling = Number(db.prepare(`
      SELECT count(*) AS cnt
      FROM chat_interest_candidates c
      JOIN memory_observations o ON o.id = c.linked_observation_id
      WHERE o.status <> 'provisional'
    `).get()?.cnt)
    expect(dangling).toBe(0)
  })

  it('Residual P1 #1: off-snapshot candidate promotion captures expectedLinkedObservation and still fails CAS if observation drifts mid-flight', async () => {
    const dir = tempDir('hch-radar-res-p1-1-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 15 * dayMs)
    const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    const tOld = baseNow - 10 * dayMs
    const mOld = addHumanTurn(db, sessionId, 'Evaluating ClickHouse materialized views', tOld)
    commitChatRadarDream(db, {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
      memoryRevision: memoryRevision(db),
      groups: collectChatDreamCorpus(db, tOld + 1000),
    }, {
      candidates: [{
        topicKey: 'repo:clickhouse/clickhouse',
        title: 'ClickHouse/ClickHouse',
        anchor: 'Alert on MV updates',
        entityKind: 'repo',
        entityId: 'ClickHouse/ClickHouse',
        publicSearchQuery: 'ClickHouse/ClickHouse',
        basis: 'independent_recurring_interest',
        evidenceMessageIds: [mOld.id],
        shouldSaveInterestMemory: true,
        shouldTrackPublicWatch: true,
        pendingObservation: {
          kind: 'ongoing_fact',
          bucket: 'memory',
          draftFact: 'Evaluating ClickHouse materialized views',
          scopeNote: 'Alert on MV updates',
        },
      }],
      memoryEdits: [],
      resolutions: [],
      now: tOld + 1000,
      redact: (s) => s,
    })

    const offCand = db.prepare("SELECT id, linked_observation_id FROM chat_interest_candidates WHERE topic_key = 'repo:clickhouse/clickhouse'")
      .get() as { id: string; linked_observation_id: string }

    // Push ClickHouse outside top-24 visible snapshot
    for (let i = 0; i < 25; i++) {
      const ts = baseNow - 5 * dayMs + i * 1000
      db.prepare(`
        INSERT INTO chat_interest_candidates (
          id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
          evidence_message_ids_json, episode_keys_json, merged_topic_hashes_json,
          first_evidence_at_ms, last_evidence_at_ms, expires_at_ms,
          guard_checked_forget_revision, status, updated_at_ms
        ) VALUES (?, ?, ?, ?, 'topic', NULL, NULL, '[]', '[]', '[]', ?, ?, ?, 0, 'active', ?)
      `).run(randomUUID(), `topic:off-pad-${i}`, `Pad ${i}`, `Anchor ${i}`, ts, ts, baseNow + 30 * dayMs, ts)
    }
    expect(listVisibleChatCandidatesForDream(db, baseNow).some((c) => c.id === offCand.id)).toBe(false)

    // Promote off-snapshot candidate, but mutate its observation mid-flight -> CAS MUST cancel both memory write & promotion!
    const mNew = addHumanTurn(db, sessionId, 'Track ClickHouse/ClickHouse updates explicitly', baseNow - hourMs)
    const events: MemoryPipelineEvent[] = []
    await runChatRadarDream(db, {
      vault,
      now: () => baseNow,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => events.push(e),
      channel: {
        async infer() {
          db.prepare("UPDATE memory_observations SET draft_fact = 'Drifted off-snapshot mid-flight' WHERE id = ?")
            .run(offCand.linked_observation_id)
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'repo:clickhouse/clickhouse',
              title: 'ClickHouse/ClickHouse',
              anchor: 'Alert on MV updates',
              entityKind: 'repo',
              entityId: 'ClickHouse/ClickHouse',
              publicSearchQuery: 'ClickHouse/ClickHouse',
              basis: 'explicit_tracking_request',
              shouldSaveInterestMemory: true,
              memoryOp: 'add',
              memoryCategory: 'ongoing_fact',
              memoryFact: 'Evaluating ClickHouse materialized views',
              shouldTrackPublicWatch: true,
              evidenceMessageIds: [mNew.id],
            }],
            resolutions: [],
          })
        },
      },
    })

    expect(readMemory(db).items).toEqual([])
    expect(events.at(-1)?.observationsPromoted).toBeUndefined()
    const obsRow = db.prepare('SELECT status, draft_fact FROM memory_observations WHERE id = ?')
      .get(offCand.linked_observation_id) as { status: string; draft_fact: string }
    expect(obsRow).toEqual({ status: 'provisional', draft_fact: 'Drifted off-snapshot mid-flight' })
    const candRow = db.prepare('SELECT linked_observation_id FROM chat_interest_candidates WHERE id = ?')
      .get(offCand.id) as { linked_observation_id: string | null }
    expect(candRow.linked_observation_id).toBe(offCand.linked_observation_id)
  })

  it('Residual P1 #2: same-batch pendingObservation item followed by promotion item merges ALL same-batch evidence without creating an orphan observation', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 5 * dayMs)
    const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!
    const mA = addHumanTurn(db, sessionId, 'Initial mention of Apache Arrow Flight', baseNow - 2 * hourMs)
    const mB = addHumanTurn(db, sessionId, 'Track Apache Arrow Flight explicitly now', baseNow - hourMs)

    const res = commitChatRadarDream(db, {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
      memoryRevision: memoryRevision(db),
      groups: collectChatDreamCorpus(db, baseNow),
    }, {
      candidates: [
        {
          topicKey: 'topic:arrow-flight',
          title: 'Apache Arrow Flight',
          anchor: 'Alert on Flight SQL GA',
          entityKind: 'topic',
          entityId: 'arrow-flight',
          publicSearchQuery: 'apache arrow flight',
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [mA.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: true,
          pendingObservation: {
            kind: 'ongoing_fact',
            bucket: 'memory',
            draftFact: 'Evaluating Apache Arrow Flight',
            scopeNote: 'Alert on Flight SQL GA',
          },
        },
        {
          topicKey: 'topic:arrow-flight',
          title: 'Apache Arrow Flight',
          anchor: 'Alert on Flight SQL GA',
          entityKind: 'topic',
          entityId: 'arrow-flight',
          publicSearchQuery: 'apache arrow flight',
          basis: 'explicit_tracking_request',
          evidenceMessageIds: [mB.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: false,
          memoryEdit: {
            op: 'add',
            bucket: 'memory',
            category: 'ongoing_fact',
            content: 'Evaluating Apache Arrow Flight for zero-copy RPC',
            sourceMessageIds: [mB.id],
          },
        },
      ],
      memoryEdits: [],
      resolutions: [],
      now: baseNow,
      redact: (s) => s,
    })

    expect(res.status).toBe('committed')
    expect(res.memoriesApplied).toBe(1)
    expect(res.observationsProposed).toBe(0)
    expect(db.prepare('SELECT count(*) AS cnt FROM memory_observations').get()).toEqual({ cnt: 0 })

    const mems = readMemory(db).items
    expect(mems).toHaveLength(1)
    const sources = (db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ?')
      .all(mems[0]!.id) as Array<{ message_id: string }>).map((r) => r.message_id)
    expect(sources.sort()).toEqual([mA.id, mB.id].sort())
    const cand = db.prepare("SELECT linked_observation_id FROM chat_interest_candidates WHERE topic_key = 'topic:arrow-flight'")
      .get() as { linked_observation_id: string | null }
    expect(cand.linked_observation_id).toBeNull()
  })

  it('Residual P1 #3: cross-bucket user edit hitting an exact-content duplicate in memory does NOT consume the candidate linked memory observation', async () => {
    const dir = tempDir('hch-radar-res-p1-3-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 10 * dayMs)

    const sharedText = 'Uses strict zero-copy columnar execution'
    const mExisting = addHumanTurn(db, sessionId, 'Note: Uses strict zero-copy columnar execution', baseNow - 9 * dayMs)
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'memory',
      category: 'ongoing_fact',
      content: sharedText,
      sourceMessageIds: [mExisting.id],
    }], { snapshotRevision: memoryRevision(db), now: baseNow - 9 * dayMs, redact: (s) => s, author: { kind: 'dream' } })

    const t1 = baseNow - 8 * dayMs
    const m1 = addHumanTurn(db, sessionId, 'Evaluating apache/datafusion query engine', t1 - hourMs)
    await runChatRadarDream(db, {
      vault,
      now: () => t1,
      shutdown: new AbortController().signal,
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'repo:apache/datafusion',
              title: 'apache/datafusion',
              anchor: 'Alert on release',
              entityKind: 'repo',
              entityId: 'apache/datafusion',
              publicSearchQuery: 'apache/datafusion',
              basis: 'independent_recurring_interest',
              shouldSaveInterestMemory: true,
              memoryCategory: 'ongoing_fact',
              memoryFact: 'Evaluating apache/datafusion query engine',
              shouldTrackPublicWatch: true,
              evidenceMessageIds: [m1.id],
            }],
            resolutions: [],
          })
        },
      },
    })

    const cand = listActiveChatCandidates(db, t1)[0]!
    const linkedObsId = cand.linkedObservationId!
    expect(linkedObsId).toBeTruthy()

    // Dream 2 emits a 'user' preference edit whose content exactly duplicates the existing 'memory' item ->
    // applyMemoryEdits returns duplicate(exact_content, resultingBucket: 'memory'), which MUST NOT consume linkedObsId!
    const m2 = addHumanTurn(db, sessionId, 'I prefer strict zero-copy columnar execution too', baseNow - hourMs)
    const events: MemoryPipelineEvent[] = []
    await runChatRadarDream(db, {
      vault,
      now: () => baseNow,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => events.push(e),
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'repo:apache/datafusion',
              mergeIntoCandidateId: cand.id,
              title: 'apache/datafusion',
              anchor: 'Alert on release',
              entityKind: 'repo',
              entityId: 'apache/datafusion',
              publicSearchQuery: 'apache/datafusion',
              basis: 'independent_recurring_interest',
              shouldSaveInterestMemory: true,
              memoryOp: 'add',
              memoryBucket: 'user',
              memoryCategory: 'preference',
              memoryFact: sharedText,
              shouldTrackPublicWatch: true,
              evidenceMessageIds: [m2.id],
            }],
            resolutions: [],
          })
        },
      },
    })

    expect(events.at(-1)?.observationsPromoted).toBeUndefined()
    const obsAfter = db.prepare('SELECT status, draft_fact FROM memory_observations WHERE id = ?')
      .get(linkedObsId) as { status: string; draft_fact: string }
    expect(obsAfter).toEqual({
      status: 'provisional',
      draft_fact: 'Evaluating apache/datafusion query engine',
    })
    const candAfter = db.prepare('SELECT linked_observation_id FROM chat_interest_candidates WHERE id = ?')
      .get(cand.id) as { linked_observation_id: string | null }
    expect(candAfter.linked_observation_id).toBe(linkedObsId)
  })

  it('Recheck #2 (1): off-snapshot promoted_watch candidate with retained linked_observation_id promotes cleanly without stale_target', async () => {
    const dir = tempDir('hch-radar-recheck2-1-')
    const vault = createReadyVault(dir)
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 15 * dayMs)
    const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    // Create a watch + linked observation on a candidate, then mark candidate promoted_watch (off-snapshot!)
    const tOld = baseNow - 10 * dayMs
    const mOld = addHumanTurn(db, sessionId, 'Watching oxigraph/oxigraph RDF store', tOld)
    commitChatRadarDream(db, {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
      memoryRevision: memoryRevision(db),
      groups: collectChatDreamCorpus(db, tOld + 1000),
    }, {
      candidates: [{
        topicKey: 'repo:oxigraph/oxigraph',
        title: 'oxigraph/oxigraph',
        anchor: 'Alert on v0.5 release',
        entityKind: 'repo',
        entityId: 'oxigraph/oxigraph',
        publicSearchQuery: 'oxigraph/oxigraph',
        basis: 'independent_recurring_interest',
        evidenceMessageIds: [mOld.id],
        shouldSaveInterestMemory: true,
        shouldTrackPublicWatch: true,
        pendingObservation: {
          kind: 'ongoing_fact',
          bucket: 'memory',
          draftFact: 'Evaluating oxigraph/oxigraph RDF store',
          scopeNote: 'Alert on v0.5 release',
        },
      }],
      memoryEdits: [],
      resolutions: [],
      now: tOld + 1000,
      redact: (s) => s,
    })

    const candRow = db.prepare("SELECT id, linked_observation_id FROM chat_interest_candidates WHERE topic_key = 'repo:oxigraph/oxigraph'")
      .get() as { id: string; linked_observation_id: string }
    db.prepare("UPDATE chat_interest_candidates SET status = 'promoted_watch' WHERE id = ?").run(candRow.id)

    // Verify candidate is outside visibleCandidates (promoted_watch is excluded from listVisibleChatCandidatesForDream)
    expect(listVisibleChatCandidatesForDream(db, baseNow).some((c) => c.id === candRow.id)).toBe(false)

    // Now promote memory for that off-snapshot promoted_watch candidate -> MUST succeed (not fail with stale_target!)
    const mNew = addHumanTurn(db, sessionId, 'Using oxigraph/oxigraph across projects now', baseNow - hourMs)
    const events: MemoryPipelineEvent[] = []
    await runChatRadarDream(db, {
      vault,
      now: () => baseNow,
      shutdown: new AbortController().signal,
      memoryPipelineObserver: (e) => events.push(e),
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'repo:oxigraph/oxigraph',
              title: 'oxigraph/oxigraph',
              anchor: 'Alert on v0.5 release',
              entityKind: 'repo',
              entityId: 'oxigraph/oxigraph',
              publicSearchQuery: 'oxigraph/oxigraph',
              basis: 'explicit_tracking_request',
              shouldSaveInterestMemory: true,
              memoryOp: 'add',
              memoryCategory: 'ongoing_fact',
              memoryFact: 'Evaluating oxigraph/oxigraph RDF store',
              shouldTrackPublicWatch: false,
              evidenceMessageIds: [mNew.id],
            }],
            resolutions: [],
          })
        },
      },
    })

    const mems = readMemory(db).items
    expect(mems).toHaveLength(1)
    expect(events.at(-1)?.observationsPromoted).toBe(1)
    const sources = (db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ?')
      .all(mems[0]!.id) as Array<{ message_id: string }>).map((r) => r.message_id)
    expect(sources.sort()).toEqual([mOld.id, mNew.id].sort())
    const obsAfter = db.prepare('SELECT status, promoted_item_id FROM memory_observations WHERE id = ?')
      .get(candRow.linked_observation_id) as { status: string; promoted_item_id: string | null }
    expect(obsAfter).toEqual({ status: 'promoted', promoted_item_id: mems[0]!.id })
  })

  it('Recheck #2 (2): same-batch pendingObservation + exact_content duplicate promotion (no prior obs) persists ALL batch sources without orphan obs', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 5 * dayMs)
    const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    const dupFact = 'Evaluating Apache DataFusion Comet for Spark acceleration'
    const mExisting = addHumanTurn(db, sessionId, 'Note on DataFusion Comet', baseNow - 4 * dayMs)
    commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'memory',
      category: 'ongoing_fact',
      content: dupFact,
      sourceMessageIds: [mExisting.id],
    }], { snapshotRevision: memoryRevision(db), now: baseNow - 4 * dayMs, redact: (s) => s, author: { kind: 'dream' } })
    const existingItem = readMemory(db).items[0]!

    const mA = addHumanTurn(db, sessionId, 'Mentioning DataFusion Comet again', baseNow - 2 * hourMs)
    const mB = addHumanTurn(db, sessionId, 'Definitely keep tracking DataFusion Comet', baseNow - hourMs)

    const res = commitChatRadarDream(db, {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
      memoryRevision: memoryRevision(db),
      groups: collectChatDreamCorpus(db, baseNow),
    }, {
      candidates: [
        {
          topicKey: 'topic:datafusion-comet',
          title: 'DataFusion Comet',
          anchor: 'Alert on release',
          entityKind: 'topic',
          entityId: 'datafusion-comet',
          publicSearchQuery: 'datafusion comet',
          basis: 'independent_recurring_interest',
          evidenceMessageIds: [mA.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: true,
          pendingObservation: {
            kind: 'ongoing_fact',
            bucket: 'memory',
            draftFact: dupFact,
            scopeNote: 'Alert on release',
          },
        },
        {
          topicKey: 'topic:datafusion-comet',
          title: 'DataFusion Comet',
          anchor: 'Alert on release',
          entityKind: 'topic',
          entityId: 'datafusion-comet',
          publicSearchQuery: 'datafusion comet',
          basis: 'explicit_tracking_request',
          evidenceMessageIds: [mB.id],
          shouldSaveInterestMemory: true,
          shouldTrackPublicWatch: false,
          memoryEdit: {
            op: 'add',
            bucket: 'memory',
            category: 'ongoing_fact',
            content: dupFact,
            sourceMessageIds: [mB.id],
          },
        },
      ],
      memoryEdits: [],
      resolutions: [],
      now: baseNow,
      redact: (s) => s,
    })

    expect(res.status).toBe('committed')
    expect(res.observationsProposed).toBe(0)
    expect(db.prepare('SELECT count(*) AS cnt FROM memory_observations').get()).toEqual({ cnt: 0 })

    const sources = (db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id = ?')
      .all(existingItem.id) as Array<{ message_id: string }>).map((r) => r.message_id)
    expect(sources.sort()).toEqual([mExisting.id, mA.id, mB.id].sort())
  })
})
