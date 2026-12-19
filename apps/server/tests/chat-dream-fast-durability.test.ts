import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ambientWatches, createAmbientWatch } from '../src/db/ambient-watch.ts'
import { getAmbientGrant } from '../src/db/ambient.ts'
import {
  chatMaxNewWatchesPerDream,
  chatRadarDreamDue,
  hasChatRadarPendingCorpus,
} from '../src/db/chat-dream-radar.ts'
import { enqueueChatFastRadarJob } from '../src/db/chat-fast-radar-jobs.ts'
import { openDatabase } from '../src/db/database.ts'
import { hasDreamPendingCorpus } from '../src/db/memory-dream.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { memoryRevision, readMemory, recordHumanMemoryMessage } from '../src/db/memory-items.ts'
import { claimReview, finishReview } from '../src/db/memory-review.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { CHAT_AMBIENT_GRANT_ID } from '../src/db/migration-chat-dream-radar.ts'
import { createSession, insertTimelineMessage } from '../src/db/sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { planPublicSearch } from '../src/services/ambient-query.ts'
import { runChatRadarDream } from '../src/services/chat-dream-radar.ts'
import { createMemoryCoordinator, maxIdleDreamBacklogPasses } from '../src/services/memory-coordinator.ts'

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
    const maxSeq = Number(db.prepare('SELECT max(seq) AS seq FROM messages WHERE session_id = ?').get(sessionId)?.seq ?? msg.seq)
    db.prepare('UPDATE memory_review_watermarks SET reviewed_through_seq = max(reviewed_through_seq, ?) WHERE session_id = ?')
      .run(maxSeq, sessionId)
  }
  return msg
}

describe('W4 Fast Radar durability, preemption stop & shared tick budget', () => {
  it('atomically enqueues Fast Radar on auto finishReview, while manual consolidate re-claiming a pending turns job NEVER enqueues or runs Fast Radar', async () => {
    const dir = tempDir('hch-w4-manual-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - 2 * dayMs)

    // 1. Auto finishReview atomically enqueues chat_fast_radar_jobs inside its transaction.
    const mAuto = addHumanTurn(db, sessionId, 'Auto review message about rust-lang/rust', now - dayMs - hourMs, {
      reviewed: false,
    })
    const autoWindow = claimReview(db, sessionId, now - dayMs, 'turns')!
    expect(autoWindow).toBeDefined()
    expect(finishReview(db, autoWindow, [], now - dayMs + 1000, (t) => t)).toBe(0)

    const autoJobs = db.prepare('SELECT session_id, seq_start, seq_end, status FROM chat_fast_radar_jobs').all() as Array<{
      session_id: string; seq_start: number; seq_end: number; status: string
    }>
    expect(autoJobs).toEqual([{ session_id: sessionId, seq_start: 0, seq_end: mAuto.seq, status: 'pending' }])

    // Clear that auto job before testing manual consolidate re-claim of a persisted 'turns' pending job.
    db.prepare('DELETE FROM chat_fast_radar_jobs').run()

    // 2. Persist an older pending memory_review_jobs row with trigger_reason='turns', then call consolidate().
    const mManual = addHumanTurn(db, sessionId, 'Manual consolidate message about python/cpython', now - hourMs, {
      reviewed: false,
    })
    db.prepare(`
      INSERT INTO memory_review_jobs (session_id, from_seq, to_seq, trigger_reason, status, created_at_ms, updated_at_ms)
      VALUES (?, ?, ?, 'turns', 'pending', ?, ?)
    `).run(sessionId, mAuto.seq, mManual.seq, now - 30 * 60_000, now - 30 * 60_000)

    let fastGateCalls = 0
    let slowRadarCalls = 0
    let memoryDreamCalls = 0
    const coordinator = createMemoryCoordinator(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      isIdle: () => false,
      publish() {},
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) {
            fastGateCalls++
            return '{"decision":"skip"}'
          }
          if (prompt.startsWith('CHAT_RADAR_DREAM')) {
            slowRadarCalls++
            return '{"candidateUpserts":[],"resolutions":[]}'
          }
          if (prompt.startsWith('Orient: inspect both memory buckets')) {
            memoryDreamCalls++
            return '{"operations":[]}'
          }
          return '{"decision":"skip"}'
        },
      },
    })
    cleanups.push(() => { void coordinator.close() })

    // Wait for initial wake() to settle (drainMemoryReviews re-claimed? Wait: wake() runs maintain(false)!).
    // Seed a second pending 'turns' job AFTER initial wake() settles so we explicitly test consolidate() re-claiming it!
    await coordinator.tickIdle()
    db.prepare('DELETE FROM chat_fast_radar_jobs').run()
    fastGateCalls = 0
    slowRadarCalls = 0
    memoryDreamCalls = 0

    // Seed enough backlog for >1 Dream pass (if manual wasn't capped at 1) + a persisted 'turns' review job.
    const extraSessions = Array.from({ length: 4 }, (_, i) => createSession(db, `manual-extra-${i}`, now - 2 * hourMs).id)
    for (const s of extraSessions) {
      addHumanTurn(db, s, '茶'.repeat(2400), now - hourMs)
    }
    const mReclaim = addHumanTurn(db, sessionId, 'Pending turns job reclaimed by consolidate', now - 20 * 60_000, {
      reviewed: false,
    })
    db.prepare(`
      INSERT INTO memory_review_jobs (session_id, from_seq, to_seq, trigger_reason, status, created_at_ms, updated_at_ms)
      VALUES (?, ?, ?, 'turns', 'pending', ?, ?)
    `).run(sessionId, mManual.seq, mReclaim.seq, now - 10 * 60_000, now - 10 * 60_000)

    const consolidateRes = await coordinator.consolidate()
    expect(consolidateRes.result.reviewed).toBe(1)
    expect(fastGateCalls).toBe(0)
    expect(db.prepare('SELECT count(*) AS cnt FROM chat_fast_radar_jobs').get()?.cnt).toBe(0)
    // Manual consolidate() strictly runs 1 pass of Memory Dream and 1 pass of Slow Chat Radar Dream even with >1 pass backlog.
    expect(memoryDreamCalls).toBe(1)
    expect(slowRadarCalls).toBe(1)
    expect(hasDreamPendingCorpus(db)).toBe(true)
  })

  it('halts the ENTIRE maintenance tick on Fast Radar preemption or unavailability without falling through to Dream, and retries cleanly next idle tick', async () => {
    const dir = tempDir('hch-w4-fast-preempt-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - 2 * dayMs)

    for (let i = 0; i < 15; i++) {
      addHumanTurn(db, sessionId, `常规记录 ${i}`, now - dayMs + i * 1000)
    }
    const mFast = addHumanTurn(db, sessionId, 'anthropics/claude-code 还没修掉这个启动崩溃', now - hourMs, {
      reviewed: false,
    })

    let mode: 'preempt_fast' | 'unavailable_fast' | 'ok' = 'preempt_fast'
    let memoryDreamCalls = 0
    let slowRadarCalls = 0
    let fastExtractCalls = 0

    const coordinator = createMemoryCoordinator(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      isIdle: () => true,
      publish() {},
      channel: {
        async infer() { return '{"operations":[]}' },
        async inferResult(_tier, prompt) {
          if (prompt.startsWith('Triage this window')) return { outcome: 'ok', text: '{"decision":"skip"}' }
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) {
            if (mode === 'preempt_fast') return { outcome: 'preempted' }
            if (mode === 'unavailable_fast') return { outcome: 'failed', diagnostic: { code: 'model_unavailable', tier: 'hydrogen' } }
            return { outcome: 'ok', text: '{"decision":"extract"}' }
          }
          if (prompt.startsWith('CHAT_FAST_RADAR_EXTRACT')) {
            fastExtractCalls++
            return {
              outcome: 'ok',
              text: JSON.stringify({
                watches: [{
                  topicKey: 'repo:anthropics/claude-code',
                  title: 'anthropics/claude-code crash',
                  anchor: 'Track fix release for startup crash',
                  entityKind: 'repo',
                  publicSearchQuery: 'anthropics/claude-code',
                  basis: 'fast_unresolved_issue',
                  evidenceMessageIds: [mFast.id],
                }],
                resolutions: [],
              }),
            }
          }
          if (prompt.startsWith('CHAT_RADAR_DREAM')) {
            slowRadarCalls++
            return { outcome: 'ok', text: '{"candidateUpserts":[],"resolutions":[]}' }
          }
          memoryDreamCalls++
          return { outcome: 'ok', text: '{"operations":[]}' }
        },
      },
    })
    cleanups.push(() => { void coordinator.close() })

    // Initial wake() + explicit tickIdle() under preemption: Fast Radar preempted -> MUST NOT fall through to Dream or Slow Radar!
    const preemptTick = await coordinator.tickIdle()
    expect(preemptTick.result.stopReason).toBe('preempted')
    expect(memoryDreamCalls).toBe(0)
    expect(slowRadarCalls).toBe(0)
    expect(fastExtractCalls).toBe(0)
    expect(db.prepare('SELECT status, lease_token FROM chat_fast_radar_jobs').get()).toEqual({
      status: 'pending',
      lease_token: null,
    })

    // Under MemoryModelUnavailable: also halts entire tick without falling through to Dream!
    mode = 'unavailable_fast'
    const unavailTick = await coordinator.tickIdle()
    expect(unavailTick.result.stopReason).toBe('unavailable')
    expect(memoryDreamCalls).toBe(0)
    expect(slowRadarCalls).toBe(0)

    // Backfill next_attempt_at_ms so next idle tick immediately retries the durable job when mode='ok'.
    db.prepare('UPDATE chat_fast_radar_jobs SET next_attempt_at_ms = 0').run()
    mode = 'ok'
    const okTick = await coordinator.tickIdle()
    expect(okTick.result.stopReason).toBe('done')
    expect(fastExtractCalls).toBe(1)
    expect(memoryDreamCalls).toBe(1)
    expect(slowRadarCalls).toBe(1)
    expect(ambientWatches(db, now).map((w) => w.entityId)).toEqual(['anthropics/claude-code'])
    expect(db.prepare('SELECT status FROM chat_fast_radar_jobs').get()).toEqual({ status: 'completed' })
  })

  it('halts the ENTIRE maintenance tick when Forget Sweep returns stopReason=preempted without running Review, Fast, or Slow Dream', async () => {
    const dir = tempDir('hch-w4-sweep-preempt-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - 2 * dayMs)
    const chatGrant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    createAmbientWatch(db, chatGrant, {
      title: 'Safe Topic',
      ...planPublicSearch('topic', 'safe compiler target')!,
    }, now - dayMs)

    const mSecret = addHumanTurn(db, sessionId, '记住内部代号 NimbusVault', now - 2 * hourMs)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: '正在调查 NimbusVault', sourceMessageIds: [mSecret.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - hourMs, redact: (t) => t, author: { kind: 'router' } })
    forgetMemoryItem(db, readMemory(db).items[0]!.id, now - 30 * 60_000)

    // Pending review + pending Fast job + dream-due corpus all ready!
    for (let i = 0; i < 15; i++) {
      addHumanTurn(db, sessionId, `铺垫消息 ${i}`, now - 2 * hourMs + i * 1000)
    }
    const mUnreviewed = addHumanTurn(db, sessionId, '待审阅消息 vercel/next.js', now - 20 * 60_000, { reviewed: false })
    expect(enqueueChatFastRadarJob(db, { sessionId, seqStart: mSecret.seq, seqEnd: mUnreviewed.seq - 1, now: now - 20 * 60_000 })).toBe(true)

    let allowSweep = false
    let reviewCalls = 0
    let fastCalls = 0
    let dreamCalls = 0
    let slowRadarCalls = 0

    const coordinator = createMemoryCoordinator(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      isIdle: () => true,
      publish() {},
      channel: {
        async infer() { return '{"operations":[]}' },
        async inferResult(_tier, prompt) {
          if (prompt.includes('matchedWatchIds')) {
            if (!allowSweep) return { outcome: 'preempted' }
            return { outcome: 'ok', text: '{"matchedWatchIds":[],"matchedCandidateIds":[],"matchedExchangeIds":[]}' }
          }
          if (prompt.startsWith('Triage this window')) {
            reviewCalls++
            return { outcome: 'ok', text: '{"decision":"skip"}' }
          }
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) {
            fastCalls++
            return { outcome: 'ok', text: '{"decision":"skip"}' }
          }
          if (prompt.startsWith('CHAT_RADAR_DREAM')) {
            slowRadarCalls++
            return { outcome: 'ok', text: '{"candidateUpserts":[],"resolutions":[]}' }
          }
          dreamCalls++
          return { outcome: 'ok', text: '{"operations":[]}' }
        },
      },
    })
    cleanups.push(() => { void coordinator.close() })

    const preemptRes = await coordinator.tickIdle()
    expect(preemptRes.result.stopReason).toBe('preempted')
    expect(reviewCalls).toBe(0)
    expect(fastCalls).toBe(0)
    expect(dreamCalls).toBe(0)
    expect(slowRadarCalls).toBe(0)

    allowSweep = true
    const cleanRes = await coordinator.tickIdle()
    expect(cleanRes.result.stopReason).toBe('done')
    expect(reviewCalls).toBe(1)
    expect(fastCalls).toBe(2) // pre-seeded fast job + newly enqueued fast job from review
    expect(dreamCalls).toBe(1)
    expect(slowRadarCalls).toBe(1)
  })

  it('shares a single remainingInferredWatchBudget=2 across multiple Fast jobs and up to 4 Slow Dream passes while keeping explicit requests exempt', async () => {
    const dir = tempDir('hch-w4-shared-budget-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const primary = initializePrimary(db, now - 3 * dayMs)
    const s1 = createSession(db, 'fast-1', now - 2 * dayMs).id
    const s2 = createSession(db, 'fast-2', now - 2 * dayMs).id
    const s3 = createSession(db, 'slow-3', now - 2 * dayMs).id
    const s4 = createSession(db, 'slow-4', now - 2 * dayMs).id

    // Seed 2 Fast Radar jobs directly (already reviewed) before Dream runs:
    // Job 1 (s1): 1 inferred + 1 explicit -> uses 1 of 2 budget!
    const mFast1 = addHumanTurn(db, s1, 's1: 盯一下 deno/deno 的 macOS bug，顺便请帮我盯住 explicit/one', now - 2 * hourMs)
    expect(enqueueChatFastRadarJob(db, { sessionId: s1, seqStart: 0, seqEnd: mFast1.seq, now: now - 2 * hourMs })).toBe(true)

    // Job 2 (s2): 0 inferred + 1 explicit -> budget remains 1!
    const mFast2 = addHumanTurn(db, s2, 's2: 请帮我明确追踪 explicit/two', now - 2 * hourMs + 1000)
    expect(enqueueChatFastRadarJob(db, { sessionId: s2, seqStart: 0, seqEnd: mFast2.seq, now: now - 2 * hourMs + 1000 })).toBe(true)

    // Seed 4 Slow Dream passes worth of corpus (>32 KiB per pass via ~7.5 KB messages across 4 sessions * 2 episodes each)
    const slowEvidenceByTopic = new Map<string, string[]>()
    const slowTargets = [
      { key: 'repo:inferred/alpha', query: 'inferred/alpha' },
      { key: 'repo:inferred/beta', query: 'inferred/beta' },
      { key: 'repo:inferred/gamma', query: 'inferred/gamma' },
      { key: 'repo:inferred/delta', query: 'inferred/delta' },
    ]
    const slowSessions = [primary, s1, s2, s3, s4]
    for (let t = 0; t < slowTargets.length; t++) {
      const target = slowTargets[t]!
      const sessA = slowSessions[t % slowSessions.length]!
      const sessB = slowSessions[(t + 1) % slowSessions.length]!
      const mA = addHumanTurn(db, sessA, `讨论 ${target.query} 进展 ` + '茶'.repeat(2300), now - dayMs + t * hourMs)
      const mB = addHumanTurn(db, sessB, `再次关注 ${target.query} ` + '茶'.repeat(2300), now - dayMs + 8 * hourMs + t * hourMs)
      slowEvidenceByTopic.set(target.key, [mA.id, mB.id])
    }
    const mExplicitSlow = addHumanTurn(db, primary, 'Slow 里也明确帮我关注 explicit/slow-three', now - hourMs)

    let slowDreamCalls = 0
    const coordinator = createMemoryCoordinator(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      isIdle: () => true,
      publish() {},
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) return '{"decision":"extract"}'
          if (prompt.startsWith('CHAT_FAST_RADAR_EXTRACT')) {
            const payload = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1)) as {
              messages: Array<{ id: string }>
            }
            const id = payload.messages[0]!.id
            if (id === mFast1.id) {
              return JSON.stringify({
                watches: [
                  {
                    topicKey: 'repo:fast/inferred-one',
                    title: 'fast/inferred-one',
                    anchor: 'Track fast/inferred-one',
                    entityKind: 'repo',
                    publicSearchQuery: 'fast/inferred-one',
                    basis: 'fast_unresolved_issue',
                    evidenceMessageIds: [mFast1.id],
                  },
                  {
                    topicKey: 'repo:explicit/one',
                    title: 'explicit/one',
                    anchor: 'Track explicit/one',
                    entityKind: 'repo',
                    publicSearchQuery: 'explicit/one',
                    basis: 'explicit_tracking_request',
                    evidenceMessageIds: [mFast1.id],
                  },
                ],
                resolutions: [],
              })
            }
            return JSON.stringify({
              watches: [{
                topicKey: 'repo:explicit/two',
                title: 'explicit/two',
                anchor: 'Track explicit/two',
                entityKind: 'repo',
                publicSearchQuery: 'explicit/two',
                basis: 'explicit_tracking_request',
                evidenceMessageIds: [mFast2.id],
              }],
              resolutions: [],
            })
          }
          if (prompt.startsWith('CHAT_RADAR_DREAM')) {
            slowDreamCalls++
            const payload = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1)) as {
              sessions: Array<{ messages: Array<{ id: string }> }>
            }
            const visibleIds = new Set(payload.sessions.flatMap((s) => s.messages.map((m) => m.id)))
            const candidateUpserts: Array<Record<string, unknown>> = []
            for (const [topicKey, evIds] of slowEvidenceByTopic) {
              const matched = evIds.filter((id) => visibleIds.has(id))
              if (matched.length > 0) {
                const entity = topicKey.slice('repo:'.length)
                candidateUpserts.push({
                  topicKey,
                  title: entity,
                  anchor: `Track ${entity}`,
                  entityKind: 'repo',
                  entityId: entity,
                  publicSearchQuery: entity,
                  basis: 'independent_recurring_interest',
                  shouldSaveInterestMemory: false,
                  shouldTrackPublicWatch: true,
                  evidenceMessageIds: matched,
                })
              }
            }
            if (visibleIds.has(mExplicitSlow.id)) {
              candidateUpserts.push({
                topicKey: 'repo:explicit/slow-three',
                title: 'explicit/slow-three',
                anchor: 'Track explicit/slow-three',
                entityKind: 'repo',
                entityId: 'explicit/slow-three',
                publicSearchQuery: 'explicit/slow-three',
                basis: 'explicit_tracking_request',
                shouldSaveInterestMemory: false,
                shouldTrackPublicWatch: true,
                evidenceMessageIds: [mExplicitSlow.id],
              })
            }
            return JSON.stringify({ candidateUpserts, resolutions: [] })
          }
          return '{"operations":[]}'
        },
      },
    })
    cleanups.push(() => { void coordinator.close() })

    await coordinator.tickIdle()
    expect(slowDreamCalls).toBeGreaterThanOrEqual(2)
    expect(slowDreamCalls).toBeLessThanOrEqual(maxIdleDreamBacklogPasses)

    const watches = ambientWatches(db, now)
    const inferredWatches = watches.filter((w) => w.origin !== 'explicit')
    const explicitWatches = watches.filter((w) => w.origin === 'explicit')
    // Total inferred watches created across Fast (1) + multiple Slow passes (1) MUST strictly <= chatMaxNewWatchesPerDream (2)!
    expect(inferredWatches.length).toBe(chatMaxNewWatchesPerDream)
    expect(inferredWatches.some((w) => w.entityId === 'fast/inferred-one')).toBe(true)
    // Explicit requests remain completely exempt from the inferred budget!
    expect(explicitWatches.map((w) => w.entityId).sort()).toEqual(['explicit/one', 'explicit/slow-three', 'explicit/two'])
  })

  it('decrements remainingInferredWatchBudget after EACH Fast job inside one drain so Slow receives remaining=0 when Fast hits 2', async () => {
    const dir = tempDir('hch-w4-fast-per-job-budget-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const primary = initializePrimary(db, now - 3 * dayMs)
    const s1 = createSession(db, 'fast-a', now - 2 * dayMs).id
    const s2 = createSession(db, 'fast-b', now - 2 * dayMs).id

    const mA = addHumanTurn(db, s1, 's1: fast-a inferred + explicit', now - 2 * hourMs)
    expect(enqueueChatFastRadarJob(db, { sessionId: s1, seqStart: 0, seqEnd: mA.seq, now: now - 2 * hourMs })).toBe(true)

    const mB = addHumanTurn(db, s2, 's2: fast-b 2 inferred + explicit', now - 2 * hourMs + 1000)
    expect(enqueueChatFastRadarJob(db, { sessionId: s2, seqStart: 0, seqEnd: mB.seq, now: now - 2 * hourMs + 1000 })).toBe(true)

    const mSlowA = addHumanTurn(db, primary, 'slow recurring topic', now - dayMs)
    const mSlowB = addHumanTurn(db, s1, 'slow recurring topic again', now - dayMs + 8 * hourMs)
    const mSlowExplicit = addHumanTurn(db, primary, 'slow explicit request', now - hourMs)

    let slowDreamCalls = 0
    const coordinator = createMemoryCoordinator(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      isIdle: () => true,
      publish() {},
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) return '{"decision":"extract"}'
          if (prompt.startsWith('CHAT_FAST_RADAR_EXTRACT')) {
            const payload = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1)) as {
              messages: Array<{ id: string }>
            }
            const id = payload.messages[0]!.id
            if (id === mA.id) {
              return JSON.stringify({
                watches: [
                  {
                    topicKey: 'repo:fast/a-inferred',
                    title: 'fast/a-inferred',
                    anchor: 'Track fast/a-inferred',
                    entityKind: 'repo',
                    publicSearchQuery: 'fast/a-inferred',
                    basis: 'fast_unresolved_issue',
                    evidenceMessageIds: [mA.id],
                  },
                  {
                    topicKey: 'repo:fast/a-explicit',
                    title: 'fast/a-explicit',
                    anchor: 'Track fast/a-explicit',
                    entityKind: 'repo',
                    publicSearchQuery: 'fast/a-explicit',
                    basis: 'explicit_tracking_request',
                    evidenceMessageIds: [mA.id],
                  },
                ],
                resolutions: [],
              })
            }
            return JSON.stringify({
              watches: [
                {
                  topicKey: 'repo:fast/b-inferred-1',
                  title: 'fast/b-inferred-1',
                  anchor: 'Track fast/b-inferred-1',
                  entityKind: 'repo',
                  publicSearchQuery: 'fast/b-inferred-1',
                  basis: 'fast_unresolved_issue',
                  evidenceMessageIds: [mB.id],
                },
                {
                  topicKey: 'repo:fast/b-inferred-2',
                  title: 'fast/b-inferred-2',
                  anchor: 'Track fast/b-inferred-2',
                  entityKind: 'repo',
                  publicSearchQuery: 'fast/b-inferred-2',
                  basis: 'fast_unresolved_issue',
                  evidenceMessageIds: [mB.id],
                },
              ],
              resolutions: [],
            })
          }
          if (prompt.startsWith('CHAT_RADAR_DREAM')) {
            slowDreamCalls++
            return JSON.stringify({
              candidateUpserts: [
                {
                  topicKey: 'repo:slow/inferred-blocked',
                  title: 'slow/inferred-blocked',
                  anchor: 'Track slow/inferred-blocked',
                  entityKind: 'repo',
                  entityId: 'slow/inferred-blocked',
                  publicSearchQuery: 'slow/inferred-blocked',
                  basis: 'independent_recurring_interest',
                  shouldSaveInterestMemory: false,
                  shouldTrackPublicWatch: true,
                  evidenceMessageIds: [mSlowA.id, mSlowB.id],
                },
                {
                  topicKey: 'repo:slow/explicit-ok',
                  title: 'slow/explicit-ok',
                  anchor: 'Track slow/explicit-ok',
                  entityKind: 'repo',
                  entityId: 'slow/explicit-ok',
                  publicSearchQuery: 'slow/explicit-ok',
                  basis: 'explicit_tracking_request',
                  shouldSaveInterestMemory: false,
                  shouldTrackPublicWatch: true,
                  evidenceMessageIds: [mSlowExplicit.id],
                },
              ],
              resolutions: [],
            })
          }
          return '{"operations":[]}'
        },
      },
    })
    cleanups.push(() => { void coordinator.close() })

    await coordinator.tickIdle()
    expect(slowDreamCalls).toBe(1)

    const watches = ambientWatches(db, now)
    const inferred = watches.filter((w) => w.origin !== 'explicit')
    const explicit = watches.filter((w) => w.origin === 'explicit')
    expect(inferred.map((w) => w.entityId).sort()).toEqual(['fast/a-inferred', 'fast/b-inferred-1'])
    expect(explicit.map((w) => w.entityId).sort()).toEqual(['fast/a-explicit', 'slow/explicit-ok'])
  })

  it('drains Memory Dream idle backlog up to 4 passes when watermarksAdvanced > 0 even if applied === 0, and halts on preemption', async () => {
    const dir = tempDir('hch-w4-dream-backlog-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const primary = initializePrimary(db, now - 3 * dayMs)
    const sessions = [primary, ...Array.from({ length: 4 }, (_, i) => createSession(db, `dream-s-${i}`, now - 2 * dayMs).id)]

    // 5 sessions * 3 messages of ~7.2 KB = ~108 KB -> >4 passes of 24 KiB Dream corpus!
    // Each pass advances watermarks even when Dream returns operations:[] (applied === 0).
    for (const s of sessions) {
      for (let i = 0; i < 3; i++) {
        addHumanTurn(db, s, `s=${s} msg=${i} ` + '茶'.repeat(2400), now - dayMs + i * 1000)
      }
    }

    let idle = false
    let dreamCalls = 0
    let slowRadarCalls = 0
    let preemptOnPass: number | null = null
    const coordinator = createMemoryCoordinator(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      isIdle: () => idle,
      publish() {},
      channel: {
        async infer() { return '{"operations":[]}' },
        async inferResult(_tier, prompt) {
          if (prompt.startsWith('CHAT_RADAR_DREAM')) {
            slowRadarCalls++
            return { outcome: 'ok', text: '{"candidateUpserts":[],"resolutions":[]}' }
          }
          dreamCalls++
          if (preemptOnPass !== null && dreamCalls === preemptOnPass) {
            return { outcome: 'preempted' }
          }
          return { outcome: 'ok', text: '{"operations":[]}' }
        },
      },
    })
    cleanups.push(() => { void coordinator.close() })

    await coordinator.tickIdle() // settle initial wake() while not idle
    expect(dreamCalls).toBe(0)
    idle = true

    // Pass 1..4 run in one idle tick (because watermarksAdvanced > 0 even though applied === 0), capped at 4!
    const res1 = await coordinator.tickIdle()
    expect(dreamCalls).toBe(maxIdleDreamBacklogPasses)
    expect(res1.result.dream).toBe(0)
    expect(hasDreamPendingCorpus(db)).toBe(true) // 5th pass worth of corpus still pending!
    expect(slowRadarCalls).toBe(maxIdleDreamBacklogPasses) // Slow radar also bounded at <=4

    // Reset watermarks to simulate a second idle tick where pass 2 of Memory Dream gets preempted -> halts tick immediately!
    db.prepare('UPDATE memory_review_watermarks SET dreamed_through_seq = 0, radar_dreamed_through_seq = 0').run()
    db.prepare("DELETE FROM kv_state WHERE key IN ('memory_dream_last_run_at_ms', 'chat_radar_dream_last_run_at_ms')").run()
    dreamCalls = 0
    slowRadarCalls = 0
    preemptOnPass = 2

    const res2 = await coordinator.tickIdle()
    expect(dreamCalls).toBe(2)
    expect(res2.result.stopReason).toBe('preempted')
    expect(slowRadarCalls).toBe(0) // Halted before entering Slow Chat Radar Dream!

    // Advance watermarks so 1 message (~7.2 KB) remains per session (5 * 7.2 KB = ~36 KB -> 2 passes of 24 KiB).
    db.prepare('UPDATE memory_review_watermarks SET dreamed_through_seq = 2').run()
    db.prepare("DELETE FROM kv_state WHERE key IN ('memory_dream_last_run_at_ms', 'chat_radar_dream_last_run_at_ms')").run()
    dreamCalls = 0
    slowRadarCalls = 0
    preemptOnPass = null

    const res3 = await coordinator.tickIdle()
    expect(res3.result.stopReason).toBe('done')
    expect(dreamCalls).toBe(2)
    expect(hasDreamPendingCorpus(db)).toBe(false)
  })

  it('supersedes pending Fast jobs when Slow Dream covers their window and safely recovers expired leases across coordinator restarts', async () => {
    const dir = tempDir('hch-w4-supersede-restart-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - 2 * dayMs)

    const m1 = addHumanTurn(db, sessionId, '先关注一下 sqlite/sqlite 的新版本', now - 2 * hourMs)
    expect(enqueueChatFastRadarJob(db, { sessionId, seqStart: 0, seqEnd: m1.seq, now: now - 2 * hourMs })).toBe(true)

    // Slow Dream covers [0, m1.seq] -> atomically supersedes the pending Fast job!
    const slowRes = await runChatRadarDream(db, {
      vault,
      now: () => now - hourMs,
      shutdown: new AbortController().signal,
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'repo:sqlite/sqlite',
              title: 'sqlite/sqlite',
              anchor: 'Track sqlite releases',
              entityKind: 'repo',
              entityId: 'sqlite/sqlite',
              publicSearchQuery: 'sqlite/sqlite',
              basis: 'explicit_tracking_request',
              shouldSaveInterestMemory: false,
              shouldTrackPublicWatch: true,
              evidenceMessageIds: [m1.id],
            }],
            resolutions: [],
          })
        },
      },
    })
    expect(slowRes).toBe(1)
    expect(db.prepare('SELECT status FROM chat_fast_radar_jobs WHERE session_id = ? AND seq_end = ?').get(sessionId, m1.seq))
      .toEqual({ status: 'superseded' })
    expect(hasChatRadarPendingCorpus(db)).toBe(false)

    // Next turn creates a new Fast job whose worker crashed mid-lease (status='running', expired lease_until_ms).
    const m2 = addHumanTurn(db, sessionId, '另外 vercel/turborepo 最近 release 还没修 bug', now - 30 * 60_000)
    expect(enqueueChatFastRadarJob(db, { sessionId, seqStart: m1.seq, seqEnd: m2.seq, now: now - 30 * 60_000 })).toBe(true)
    db.prepare(`
      UPDATE chat_fast_radar_jobs
      SET status = 'running', lease_token = 'crashed-lease', lease_until_ms = ?
      WHERE seq_end = ?
    `).run(now - 5_000, m2.seq)

    // First coordinator shuts down; new coordinator takes over the same DB and drains the expired running lease once.
    const oldCoord = createMemoryCoordinator(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      isIdle: () => false,
      publish() {},
      channel: { async infer() { return '{"decision":"skip"}' } },
    })
    await oldCoord.close()

    let fastCalls = 0
    const newCoord = createMemoryCoordinator(db, {
      vault,
      now: () => now + 1000,
      shutdown: new AbortController().signal,
      isIdle: () => false,
      publish() {},
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) {
            fastCalls++
            return '{"decision":"extract"}'
          }
          if (prompt.startsWith('CHAT_FAST_RADAR_EXTRACT')) {
            return JSON.stringify({
              watches: [{
                topicKey: 'repo:vercel/turborepo',
                title: 'vercel/turborepo',
                anchor: 'Track turborepo fix',
                entityKind: 'repo',
                publicSearchQuery: 'vercel/turborepo',
                basis: 'fast_unresolved_issue',
                evidenceMessageIds: [m2.id],
              }],
              resolutions: [],
            })
          }
          return '{"decision":"skip"}'
        },
      },
    })
    cleanups.push(() => { void newCoord.close() })

    await newCoord.tickIdle()
    expect(fastCalls).toBe(1)
    expect(ambientWatches(db, now + 1000).map((w) => w.entityId).sort()).toEqual(['sqlite/sqlite', 'vercel/turborepo'])
    expect(db.prepare('SELECT status FROM chat_fast_radar_jobs WHERE seq_end = ?').get(m2.seq)).toEqual({ status: 'completed' })
  })
})
