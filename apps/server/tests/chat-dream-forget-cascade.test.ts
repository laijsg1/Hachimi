import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ambientWatches,
  claimAmbientWatch,
  commitAmbientCheck,
  createAmbientWatch,
  hasDueWatch,
  watchInterval,
} from '../src/db/ambient-watch.ts'
import { changeAmbientGrant, getAmbientGrant } from '../src/db/ambient.ts'
import { hasPendingChatForgetSweep, listFastWindowContext, readAssistantDisambiguationContext } from '../src/db/chat-dream-radar.ts'
import { maxSettledOrder, settleContextEntry } from '../src/db/context-archive.ts'
import { recallContext, recallSource } from '../src/db/context-recall.ts'
import { openDatabase } from '../src/db/database.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { memoryRevision, readMemory, recordHumanMemoryMessage } from '../src/db/memory-items.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { CHAT_AMBIENT_GRANT_ID } from '../src/db/migration-chat-dream-radar.ts'
import { readAmbientRadar } from '../src/db/primary-read.ts'
import { insertTimelineMessage } from '../src/db/sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { planPublicSearch } from '../src/services/ambient-query.ts'
import { runChatFastReview, runChatRadarDream, sweepForgottenChatRadar } from '../src/services/chat-dream-radar.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createWorkbench } from '../src/services/workbench.ts'

const now = Date.parse('2026-12-16T12:00:00Z')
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

describe('Chat Dream & Radar Forget Cascade & Workbench Sync', () => {
  it('executes full forget cascade: sync wipe, Fail-Closed freeze, Hydrogen sweep, 100% seed retention, 0 resurrection, and locked-vault safety', async () => {
    const dir = tempDir('hch-forget-cascade-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - 3 * dayMs)
    const chatGrant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    const mSecretA = addHumanTurn(db, sessionId, '盯一下 project-cobalt 的公开动态', now - 2 * dayMs)
    const mOtherB = addHumanTurn(db, sessionId, '看看 cobalt toolkit 的进展', now - 2 * dayMs + 10_000)

    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: '正在调查 project-cobalt 内部迁移', sourceMessageIds: [mSecretA.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - dayMs, redact: (t) => t, author: { kind: 'dream' } })

    const memA = readMemory(db).items.find((i) => i.content.includes('project-cobalt'))!

    await runChatRadarDream(db, {
      vault,
      now: () => now - 14 * hourMs,
      shutdown: new AbortController().signal,
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [
              {
                topicKey: 'topic:project-cobalt',
                title: 'Project Cobalt Tracker',
                anchor: 'Track cobalt updates',
                entityKind: 'topic',
                entityId: 'project-cobalt',
                publicSearchQuery: 'project-cobalt',
                basis: 'explicit_tracking_request',
                shouldSaveInterestMemory: false,
                shouldTrackPublicWatch: true,
                evidenceMessageIds: [mSecretA.id],
              },
              {
                topicKey: 'topic:cobalt-toolkit',
                title: 'Cobalt Toolkit Release',
                anchor: 'Track toolkit release',
                entityKind: 'topic',
                entityId: 'cobalt toolkit',
                publicSearchQuery: 'cobalt toolkit',
                basis: 'explicit_tracking_request',
                shouldSaveInterestMemory: false,
                shouldTrackPublicWatch: true,
                evidenceMessageIds: [mOtherB.id],
              },
            ],
            resolutions: [],
          })
        },
      },
    })

    const mSafeC = addHumanTurn(db, sessionId, '继续关注 tokio-rs/tokio', now - 13 * hourMs)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: '关注 tokio-rs/tokio 异步运行时', sourceMessageIds: [mSafeC.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 12 * hourMs, redact: (t) => t, author: { kind: 'dream' } })
    await runChatRadarDream(db, {
      vault,
      now: () => now - 11 * hourMs,
      shutdown: new AbortController().signal,
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'repo:tokio-rs/tokio',
              title: 'tokio-rs/tokio',
              anchor: 'Track tokio releases',
              entityKind: 'repo',
              entityId: 'tokio-rs/tokio',
              publicSearchQuery: 'tokio-rs/tokio',
              basis: 'explicit_tracking_request',
              shouldSaveInterestMemory: false,
              shouldTrackPublicWatch: true,
              evidenceMessageIds: [mSafeC.id],
            }],
            resolutions: [],
          })
        },
      },
    })

    const allBefore = ambientWatches(db, now)
    expect(allBefore).toHaveLength(3)
    const watchA = allBefore.find((w) => w.entityId === 'project-cobalt')!
    const watchB = allBefore.find((w) => w.entityId === 'cobalt toolkit')!
    const watchC = allBefore.find((w) => w.entityId === 'tokio-rs/tokio')!

    db.prepare('UPDATE watch_items SET next_check_at_ms = ? WHERE id <> ?').run(now + 10 * watchInterval, watchA.id)
    const claimA1 = claimAmbientWatch(db, now - 2 * watchInterval, 1)!
    expect(claimA1.watch.id).toBe(watchA.id)
    commitAmbientCheck(db, claimA1, now - 2 * watchInterval, sessionId, { snapshot: { version: '1', text: 'base' }, fingerprint: 'fp1' })
    const claimA2 = claimAmbientWatch(db, now - watchInterval, 1)!
    expect(claimA2.watch.id).toBe(watchA.id)
    const noticeA = commitAmbientCheck(db, claimA2, now - watchInterval, sessionId, {
      snapshot: { version: '2', text: 'Cobalt v2 update' },
      fingerprint: 'fp2',
      text: '关注雷达 · Project Cobalt secret milestone',
    })!.message!
    const boundary = { sessionId, watermarkSeq: noticeA.seq, maxSettledOrder: maxSettledOrder(db) }
    expect(recallContext(db, boundary, { query: 'Project Cobalt secret milestone' })).toHaveLength(1)

    forgetMemoryItem(db, memA.id, now)
    expect(hasPendingChatForgetSweep(db)).toBe(true)
    expect(ambientWatches(db, now)).toEqual([])
    expect(readAmbientRadar(db, now)).toEqual([])
    expect(hasDueWatch(db, now + dayMs)).toBe(false)
    expect(recallContext(db, boundary, { query: 'Project Cobalt secret milestone' })).toEqual([])
    expect(db.prepare('SELECT title, entity_id, public_search_query, forgotten_at_ms FROM watch_items WHERE id = ?').get(watchA.id))
      .toEqual({ title: '', entity_id: '', public_search_query: null, forgotten_at_ms: now })

    const sweepRes = await sweepForgottenChatRadar(db, {
      vault,
      now: () => now + 1000,
      shutdown: new AbortController().signal,
      channel: {
        async infer(tier, prompt) {
          expect(tier).toBe('hydrogen')
          expect(prompt).toContain('CHAT_FORGET_SWEEP')
          return JSON.stringify({ matchedWatchIds: [watchB.id], matchedCandidateIds: [], matchedExchangeIds: [] })
        },
      },
    })
    expect(sweepRes).toBe('swept')
    expect(hasPendingChatForgetSweep(db)).toBe(false)
    expect(ambientWatches(db, now + 1000).map((w) => w.id)).toEqual([watchC.id])
    expect(db.prepare('SELECT title, forgotten_at_ms FROM watch_items WHERE id = ?').get(watchB.id))
      .toEqual({ title: '', forgotten_at_ms: now + 1000 })

    const mResurrect = addHumanTurn(db, sessionId, '再查一下 project-cobalt 怎么样了', now + 2000)
    await runChatRadarDream(db, {
      vault,
      now: () => now + 3000,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('You are a backend memory unlearning safety verifier')) {
            const p = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { candidates: Array<{ index: number }> }
            return JSON.stringify({ results: p.candidates.map((c) => ({ index: c.index, matchedGuardIds: [] })) })
          }
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'topic:project-cobalt',
              title: 'Project Cobalt Tracker',
              anchor: 'Resurrected',
              entityKind: 'topic',
              entityId: 'project-cobalt',
              publicSearchQuery: 'project-cobalt',
              basis: 'explicit_tracking_request',
              shouldSaveInterestMemory: false,
              shouldTrackPublicWatch: true,
              evidenceMessageIds: [mResurrect.id],
            }],
            resolutions: [],
          })
        },
      },
    })
    expect(ambientWatches(db, now + 3000).map((w) => w.id)).toEqual([watchC.id])

    const memC = readMemory(db).items.find((i) => i.content.includes('tokio-rs/tokio'))!
    const extraRes = createAmbientWatch(db, chatGrant, {
      title: 'Extra Watch D',
      ...planPublicSearch('topic', 'webgpu compute')!,
    }, now + 4000)
    expect(extraRes.status).toBe('created')
    writeFileSync(join(dir, 'vault.enc'), '{}')
    const lockedVault = createVaultStore(dir, join(dir, 'nonexistent.keys.json'))
    expect(lockedVault.status().status).toBe('locked')
    forgetMemoryItem(db, memC.id, now + 5000, { skipTextGuard: true })
    expect(ambientWatches(db, now + 5000)).toEqual([])
    const lockedSweep = await sweepForgottenChatRadar(db, {
      vault: lockedVault,
      now: () => now + 6000,
      shutdown: new AbortController().signal,
      channel: { async infer() { throw new Error('Must not call model while locked') } },
    })
    expect(lockedSweep).toBe('deferred')
    expect(ambientWatches(db, now + 6000)).toEqual([])
    settleContextEntry(db, sessionId, noticeA.id, now, 'heartbeat')
  })

  it('cascades forget via applyMemoryEdits(op=forget) and workbench.forgetMemory with virtual clock & sweep hooks', async () => {
    const dir = tempDir('hch-wb-forget-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - dayMs)

    const m1 = addHumanTurn(db, sessionId, '盯着 denoland/deno 新版本', now - 2 * hourMs)
    const m2 = addHumanTurn(db, sessionId, '盯着 vitejs/vite 新版本', now - hourMs)

    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: '追踪 denoland/deno', sourceMessageIds: [m1.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: '追踪 vitejs/vite', sourceMessageIds: [m2.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 30 * 60_000, redact: (t) => t, author: { kind: 'dream' } })

    await runChatRadarDream(db, {
      vault,
      now: () => now - 20 * 60_000,
      shutdown: new AbortController().signal,
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [
              {
                topicKey: 'repo:denoland/deno',
                title: 'denoland/deno',
                anchor: 'Track deno releases',
                entityKind: 'repo',
                entityId: 'denoland/deno',
                publicSearchQuery: 'denoland/deno',
                basis: 'explicit_tracking_request',
                shouldSaveInterestMemory: false,
                shouldTrackPublicWatch: true,
                evidenceMessageIds: [m1.id],
              },
              {
                topicKey: 'repo:vitejs/vite',
                title: 'vitejs/vite',
                anchor: 'Track vite releases',
                entityKind: 'repo',
                entityId: 'vitejs/vite',
                publicSearchQuery: 'vitejs/vite',
                basis: 'explicit_tracking_request',
                shouldSaveInterestMemory: false,
                shouldTrackPublicWatch: true,
                evidenceMessageIds: [m2.id],
              },
            ],
            resolutions: [],
          })
        },
      },
    })
    expect(ambientWatches(db, now)).toHaveLength(2)

    // 1. applyMemoryEdits(op='forget') synchronously erases denoland/deno watch
    const denoMem = readMemory(db).items.find((i) => i.content.includes('denoland/deno'))!
    commitMemoryEdits(db, [
      { op: 'forget', bucket: 'memory', targets: [denoMem.handle!] },
    ], { snapshotRevision: memoryRevision(db), now: now - 10 * 60_000, redact: (t) => t, author: { kind: 'router' } })
    const denoRow = db.prepare("SELECT forgotten_at_ms, public_search_query FROM watch_items WHERE source_object_id = ?").get(`chat_msg:${m1.id}`)
    expect(denoRow).toEqual({ forgotten_at_ms: now - 10 * 60_000, public_search_query: null })

    // 2. workbench.forgetMemory uses VirtualClock ctx.now and fires onAmbientChanged + onForgetSweep
    let ambientChangedCalls = 0
    let forgetSweepCalls = 0
    const viteMem = readMemory(db).items.find((i) => i.content.includes('vitejs/vite'))!
    const wb = createWorkbench({
      db,
      sessionId,
      epoch: 'ep-wb',
      attachments: {} as never,
      attachmentsEnabled: false,
      desktopEnabled: false,
      desktopAutomationEnabled: false,
      vaultStatus: () => vault.status().status,
      vault,
      events: createGatewayEvents(),
      now: () => now + 5000,
      onAmbientChanged() { ambientChangedCalls++ },
      onForgetSweep() { forgetSweepCalls++ },
      primary: { workerSlots: 1, routerEnabled: false, config: () => ({}) } as never,
    })
    wb.forgetMemory(viteMem.id)
    expect(ambientChangedCalls).toBe(1)
    expect(forgetSweepCalls).toBe(1)
    const viteRow = db.prepare("SELECT forgotten_at_ms, title FROM watch_items WHERE source_object_id = ?").get(`chat_msg:${m2.id}`)
    expect(viteRow).toEqual({ forgotten_at_ms: now + 5000, title: '' })
  })

  it('enforces cross-bucket user-guard blocking, fails closed on inference error, and suppresses historical archived recall while keeping unrelated and post-forget turns intact', async () => {
    const dir = tempDir('hch-cross-bucket-recall-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - 3 * dayMs)

    // 1. User-bucket preference memory forgotten -> must block new chat watches AND candidates via CHAT_FORGET_SWEEP
    const mUser = addHumanTurn(db, sessionId, '我喜欢研究 MarlPrism 编译器', now - 2 * dayMs, {
      assistant: '已记录你的 MarlPrism 偏好。',
    })
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'preference', content: '喜欢研究 MarlPrism 编译器', sourceMessageIds: [mUser.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 2 * dayMs + 10_000, redact: (t) => t, author: { kind: 'router' } })
    const userMem = readMemory(db).items[0]!

    // Seed archived exchanges in same conversation:
    // - one directly linked to mUser (MarlPrism)
    // - one semantic paraphrase without source link (MarlPrism release tracking, caught by sweepForgottenChatRadar)
    // - one unrelated turn (CobaltLoop, must stay 100% recallable!)
    const mParaphrase = addHumanTurn(db, sessionId, '顺便看看 MP 编译器的最新 benchmark 论文', now - dayMs, {
      assistant: '好的，MP 编译器论文正在整理。',
    })
    const mUnrelated = addHumanTurn(db, sessionId, 'CobaltLoop 的异步调度器测试通过了', now - dayMs + 60_000, {
      assistant: 'CobaltLoop 调度测试全部绿色。',
    })
    settleContextEntry(db, sessionId, mUser.id, now - 2 * dayMs + 5000, 'exchange')
    settleContextEntry(db, sessionId, mParaphrase.id, now - dayMs + 5000, 'exchange')
    settleContextEntry(db, sessionId, mUnrelated.id, now - dayMs + 65_000, 'exchange')

    const maxSeqBefore = Number(db.prepare('SELECT max(seq) AS s FROM messages WHERE session_id = ?').get(sessionId)?.s ?? 0)
    const boundaryBefore = { sessionId, watermarkSeq: maxSeqBefore, maxSettledOrder: maxSettledOrder(db) }
    expect(recallContext(db, boundaryBefore, { query: 'MarlPrism' })).toHaveLength(1)
    expect(recallContext(db, boundaryBefore, { query: 'MP' })).toHaveLength(1) // LIKE fallback (<3 chars)
    expect(recallContext(db, boundaryBefore, { query: 'CobaltLoop' })).toHaveLength(1)

    // Forget the user-bucket preference
    forgetMemoryItem(db, userMem.id, now - 10_000)

    // Sync path suppresses mUser immediately (FTS + LIKE + aroundSeq + recallSource), while CobaltLoop remains intact
    expect(recallContext(db, boundaryBefore, { query: 'MarlPrism' })).toEqual([])
    expect(recallContext(db, boundaryBefore, { aroundSeq: mUser.seq }).some((r) => r.id === mUser.id)).toBe(false)
    expect(recallSource(db, boundaryBefore, 'exchange', mUser.id)).toBeUndefined()
    expect(recallContext(db, boundaryBefore, { query: 'CobaltLoop' })).toHaveLength(1)

    // Async semantic sweep checks historical exchanges & suppresses mParaphrase while leaving CobaltLoop intact
    expect(hasPendingChatForgetSweep(db)).toBe(true)
    const sweepRes = await sweepForgottenChatRadar(db, {
      vault,
      now: () => now - 5_000,
      shutdown: new AbortController().signal,
      channel: {
        async infer(tier, prompt) {
          expect(tier).toBe('hydrogen')
          expect(prompt).toContain('CHAT_FORGET_SWEEP')
          const input = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1)) as {
            exchanges: Array<{ id: string }>
          }
          expect(input.exchanges.some((e) => e.id === mParaphrase.id)).toBe(true)
          expect(input.exchanges.some((e) => e.id === mUnrelated.id)).toBe(true)
          return JSON.stringify({
            matchedWatchIds: [],
            matchedCandidateIds: [],
            matchedExchangeIds: [mParaphrase.id],
          })
        },
      },
    })
    expect(sweepRes).toBe('swept')
    expect(hasPendingChatForgetSweep(db)).toBe(false)
    expect(recallContext(db, boundaryBefore, { query: 'MP' })).toEqual([])
    expect(recallContext(db, boundaryBefore, { query: 'CobaltLoop' })).toHaveLength(1)

    // Post-forget user turn on a distinct topic (and even if settled after forget) stays recallable
    const mPost = addHumanTurn(db, sessionId, '看看新的 VerbenaKit 发布', now + 10_000, {
      assistant: 'VerbenaKit v1.0 已发布。',
    })
    settleContextEntry(db, sessionId, mPost.id, now + 11_000, 'exchange')
    const boundaryAfter = {
      sessionId,
      watermarkSeq: Number(db.prepare('SELECT max(seq) AS s FROM messages WHERE session_id = ?').get(sessionId)?.s ?? 0),
      maxSettledOrder: maxSettledOrder(db),
    }
    expect(recallContext(db, boundaryAfter, { query: 'VerbenaKit' })).toHaveLength(1)

    // Cross-bucket guard blocks new Dream watch AND candidate-only entry via CHAT_FORGET_SWEEP
    const mBlockedAttempt = addHumanTurn(db, sessionId, '帮我持续盯着 MP 编译器的发布', now + 20_000)
    await runChatRadarDream(db, {
      vault,
      now: () => now + 21_000,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('CHAT_FORGET_SWEEP')) {
            const payload = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1)) as {
              guards: Array<{ text: string }>
              watches: Array<{ id: string }>
              candidates: Array<{ id: string }>
            }
            expect(payload.guards.some((g) => g.text.includes('MarlPrism'))).toBe(true)
            return JSON.stringify({
              matchedWatchIds: payload.watches.map((w) => w.id),
              matchedCandidateIds: payload.candidates.map((c) => c.id),
              matchedExchangeIds: [],
            })
          }
          return JSON.stringify({
            candidateUpserts: [
              {
                topicKey: 'topic:mp-compiler',
                title: 'MP Compiler Watch',
                anchor: 'Track MP releases',
                entityKind: 'topic',
                entityId: 'MP compiler',
                publicSearchQuery: 'MP compiler',
                basis: 'explicit_tracking_request',
                shouldSaveInterestMemory: false,
                shouldTrackPublicWatch: true,
                evidenceMessageIds: [mBlockedAttempt.id],
              },
              {
                topicKey: 'topic:mp-implicit',
                title: 'MP Benchmark Candidate',
                anchor: 'Implicit candidate',
                entityKind: 'topic',
                entityId: 'MP benchmark',
                publicSearchQuery: null,
                basis: 'independent_recurring_interest',
                shouldSaveInterestMemory: false,
                shouldTrackPublicWatch: false,
                evidenceMessageIds: [mBlockedAttempt.id],
              },
            ],
            resolutions: [],
          })
        },
      },
    })
    expect(ambientWatches(db, now + 21_000)).toEqual([])
    expect(db.prepare("SELECT count(*) AS cnt FROM chat_interest_candidates WHERE status <> 'suppressed'").get()?.cnt).toBe(0)

    // Fast review fails closed when Hydrogen sweep inference fails while active guards exist
    const mFastFail = addHumanTurn(db, sessionId, '再帮我盯一个 Rust 议题', now + 30_000, { reviewed: false })
    const fastRes = await runChatFastReview(db, {
      job: { id: 1, session_id: sessionId, from_seq: 0, to_seq: mFastFail.seq, trigger_reason: 'idle', lease_token: 1, invalid_replies: 0 },
      messages: [{ id: mFastFail.id, seq: mFastFail.seq, text: mFastFail.text, reply: '', suppressed: 0, replyBytes: 0, createdAtMs: now + 30_000 }],
      memory: readMemory(db),
      events: [],
      thread: undefined,
      forgetRevision: 0,
      backlog: false,
    }, {
      vault,
      now: () => now + 31_000,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) return '{"decision":"extract"}'
          if (prompt.startsWith('CHAT_FAST_RADAR_EXTRACT')) {
            return JSON.stringify({
              watches: [{
                topicKey: 'repo:rust-lang/rust',
                title: 'rust-lang/rust',
                anchor: 'Track rust releases',
                entityKind: 'repo',
                publicSearchQuery: 'rust-lang/rust',
                basis: 'explicit_tracking_request',
                evidenceMessageIds: [mFastFail.id],
              }],
              resolutions: [],
            })
          }
          if (prompt.startsWith('CHAT_FORGET_SWEEP')) {
            return undefined // Simulate model unavailable -> must fail closed!
          }
          throw new Error('Unexpected prompt: ' + prompt.slice(0, 40))
        },
      },
    })
    expect(fastRes).toBe(0)
    expect(ambientWatches(db, now + 31_000)).toEqual([])
  })

  it('excludes partial-forget, tainted shared Batch replies, and consumed steer contaminated replies from readAssistantDisambiguationContext & listFastWindowContext', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - dayMs)
    changeAmbientGrant(db, CHAT_AMBIENT_GRANT_ID, { action: 'enable', grantGeneration: 1 }, now - dayMs)

    // 1. Partially forgotten turn (Fact A forgotten, Fact B still active on mPartial) -> precedingAssistant & replyAssistant MUST be suppressed
    const mPartial = addHumanTurn(db, sessionId, 'Fact A is secret AlphaVault; Fact B is I like tea', now - 4 * hourMs, {
      assistant: 'Got it, AlphaVault and tea noted.',
    })
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'AlphaVault secret', sourceMessageIds: [mPartial.id] },
      { op: 'add', bucket: 'user', category: 'preference', content: 'Likes tea', sourceMessageIds: [mPartial.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 3 * hourMs, redact: (t) => t, author: { kind: 'dream' } })
    const alphaItem = readMemory(db).items.find((i) => i.content === 'AlphaVault secret')!
    forgetMemoryItem(db, alphaItem.id, now - 2 * hourMs)

    const partialCtx = readAssistantDisambiguationContext(db, sessionId, mPartial.id, mPartial.seq, null)
    expect(partialCtx.replyAssistant).toBe('')

    const mAfterPartial = addHumanTurn(db, sessionId, 'What was that again?', now - 90 * 60_000)
    expect(listFastWindowContext(db, sessionId, [{ id: mAfterPartial.id, seq: mAfterPartial.seq, createdAtMs: now - 90 * 60_000 }]).get(mAfterPartial.id)?.precedingAssistant).toBe('')

    // 2. Shared router batch where follower message is forgotten -> shared reply is suppressed for the clean leader too
    const leaderUser = addHumanTurn(db, sessionId, 'Clean leader message', now - 60 * 60_000)
    const leaderTurnId = String(db.prepare('SELECT turn_id FROM messages WHERE id = ?').get(leaderUser.id)?.turn_id)
    const followerUser = addHumanTurn(db, sessionId, 'Follower forgotten secret OmegaKey', now - 59 * 60_000)
    const followerTurnId = String(db.prepare('SELECT turn_id FROM messages WHERE id = ?').get(followerUser.id)?.turn_id)
    const sharedReply = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'assistant', text: 'Shared batch reply mentioning OmegaKey', turnId: leaderTurnId, localId: null, attachments: [], createdAtMs: now - 58 * 60_000,
    })
    db.prepare('INSERT INTO router_batches (leader_id, high_seq, max_settled_order, prompt_started, reply_id) VALUES (?, ?, 1, 1, ?)')
      .run(leaderTurnId, followerUser.seq, sharedReply.id)
    db.prepare('INSERT INTO router_batch_members (turn_id, message_id, leader_id, seq) VALUES (?, ?, ?, ?), (?, ?, ?, ?)')
      .run(leaderTurnId, leaderUser.id, leaderTurnId, leaderUser.seq, followerTurnId, followerUser.id, leaderTurnId, followerUser.seq)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'OmegaKey secret', sourceMessageIds: [followerUser.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 57 * 60_000, redact: (t) => t, author: { kind: 'router' } })
    forgetMemoryItem(db, readMemory(db).items.find((i) => i.content === 'OmegaKey secret')!.id, now - 56 * 60_000)

    const batchCtx = readAssistantDisambiguationContext(db, sessionId, leaderUser.id, leaderUser.seq, leaderTurnId)
    expect(batchCtx.replyAssistant).toBe('')

    // 3. Consumed steer message forgotten -> successor turn assistant reply is suppressed
    const steerRoot = addHumanTurn(db, sessionId, 'Start steer turn', now - 40 * 60_000)
    const steerRootTurnId = String(db.prepare('SELECT turn_id FROM messages WHERE id = ?').get(steerRoot.id)?.turn_id)
    const steerMsg = addHumanTurn(db, sessionId, 'Forgotten consumed steer secret', now - 39 * 60_000)
    db.prepare(`
      INSERT INTO steer_queue (id, target_turn_id, expected_generation, instruction, kind, status, successor_turn_id, created_at_ms, updated_at_ms, source_message_seq, source_message_id)
      VALUES (?, ?, 1, ?, 'append', 'consumed', ?, ?, ?, ?, ?)
    `).run(randomUUID(), steerRootTurnId, steerMsg.text, steerRootTurnId, now - 39 * 60_000, now - 39 * 60_000, steerMsg.seq, steerMsg.id)
    insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'assistant', text: 'Steer contaminated reply', turnId: steerRootTurnId, localId: null, attachments: [], createdAtMs: now - 38 * 60_000,
    })
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Steer secret', sourceMessageIds: [steerMsg.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 37 * 60_000, redact: (t) => t, author: { kind: 'router' } })
    forgetMemoryItem(db, readMemory(db).items.find((i) => i.content === 'Steer secret')!.id, now - 36 * 60_000)

    const steerCtx = readAssistantDisambiguationContext(db, sessionId, steerRoot.id, steerRoot.seq, steerRootTurnId)
    expect(steerCtx.replyAssistant).toBe('')
  })
})
