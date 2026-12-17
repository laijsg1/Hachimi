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
import { getAmbientGrant } from '../src/db/ambient.ts'
import { hasPendingChatForgetSweep } from '../src/db/chat-dream-radar.ts'
import { maxSettledOrder, settleContextEntry } from '../src/db/context-archive.ts'
import { recallContext } from '../src/db/context-recall.ts'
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
import { runChatRadarDream, sweepForgottenChatRadar } from '../src/services/chat-dream-radar.ts'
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

function addHumanTurn(db: ReturnType<typeof openDatabase>, sessionId: string, text: string, createdAtMs: number) {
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
          return JSON.stringify({ matchedWatchIds: [watchB.id], matchedCandidateIds: [] })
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
})
