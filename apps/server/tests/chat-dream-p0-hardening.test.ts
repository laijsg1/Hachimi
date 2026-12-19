import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ambientWatches,
  changeWatch,
  createAmbientWatch,
} from '../src/db/ambient-watch.ts'
import { hasDuplicateLinkedPatrolNotice, recordChatWatchSuppression } from '../src/db/ambient-watch-chat.ts'
import { changeAmbientGrant, getAmbientGrant, readChatRadarDecisionRevision, reconcileAmbientSources, ambientGrants } from '../src/db/ambient.ts'
import {
  cascadeForgetChatRadarSync,
  chatRadarDreamDue,
  collectChatDreamCorpus,
  commitChatFastWatches,
  commitChatForgetSweep,
  commitChatRadarDream,
  exactGuardIdentityMatches,
  hasPendingChatForgetSweep,
  listActiveChatCandidates,
  listFastWindowContext,
  listRecentChatDismissals,
  passesChatPromotionBasis,
  readChatForgetSweepPrivacyRevision,
} from '../src/db/chat-dream-radar.ts'
import {
  claimChatFastRadarJob,
  completeChatFastRadarJob,
  enqueueChatFastRadarJob,
  failOrRetryChatFastRadarJob,
  reconcileChatFastRadarJobsThroughSeq,
  releaseChatFastRadarJob,
} from '../src/db/chat-fast-radar-jobs.ts'
import { maxSettledOrder, settleContextEntry } from '../src/db/context-archive.ts'
import { recallContext } from '../src/db/context-recall.ts'
import { openDatabase } from '../src/db/database.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import {
  memoryRevision,
  readMemory,
  recordHumanMemoryMessage,
  workerMemoryPrivacyRevision,
} from '../src/db/memory-items.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { CHAT_AMBIENT_GRANT_ID } from '../src/db/migration-chat-dream-radar.ts'
import { readState, saveState } from '../src/db/runtime-state.ts'
import { insertTimelineMessage } from '../src/db/sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { publicLookup } from '../src/services/ambient-patrol.ts'
import { matchesStoredPublicQuery, planPublicSearch, resolvePublicQuery } from '../src/services/ambient-query.ts'
import {
  drainChatFastRadarJobs,
  runChatFastRadarJob,
  runChatFastReview,
  runChatRadarDream,
  sweepForgottenChatRadar,
  sweepForgottenChatRadarDetailed,
} from '../src/services/chat-dream-radar.ts'
import { filterWatchPlansAgainstForgetGuards } from '../src/services/chat-dream-forget-sweep.ts'
import { MemoryPreempted } from '../src/services/memory-reviewer.ts'
import { createMemoryCoordinator } from '../src/services/memory-coordinator.ts'

const now = Date.parse('2026-12-17T12:00:00Z')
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

describe('P0/S1-S3 Correctness & Privacy Hardening', () => {
  it('P1: paginates historical forget sweeps past 64 exchanges with restartable cursor and suppresses oldest paraphrase', async () => {
    const dir = tempDir('hch-p1-cursor-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - 10 * dayMs)

    const mOldest = addHumanTurn(db, sessionId, '在查内部代号 ZephyrGate 的旧资料', now - 9 * dayMs, {
      assistant: '已查到 ZG-901 相关内容。',
    })
    settleContextEntry(db, sessionId, mOldest.id, now - 9 * dayMs + 5000, 'exchange')

    for (let i = 0; i < 69; i++) {
      const m = addHumanTurn(db, sessionId, `常规话题讨论 ${i}`, now - 8 * dayMs + i * 1000, {
        assistant: `常规回复 ${i}`,
      })
      settleContextEntry(db, sessionId, m.id, now - 8 * dayMs + i * 1000 + 500, 'exchange')
    }

    const mMem = addHumanTurn(db, sessionId, '记住 ZephyrGate', now - dayMs)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: '正在研究 ZephyrGate 迁移', sourceMessageIds: [mMem.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - dayMs + 1000, redact: (t) => t, author: { kind: 'router' } })
    const mem = readMemory(db).items[0]!
    forgetMemoryItem(db, mem.id, now - 10_000)

    const batchSizes: number[] = []
    let failSecondBatchOnce = true
    const firstSweep = await sweepForgottenChatRadar(db, {
      vault,
      now: () => now - 5_000,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt) {
          const payload = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1)) as { exchanges: Array<{ id: string }> }
          batchSizes.push(payload.exchanges.length)
          if (batchSizes.length === 2 && failSecondBatchOnce) {
            failSecondBatchOnce = false
            return undefined
          }
          return JSON.stringify({
            matchedWatchIds: [],
            matchedCandidateIds: [],
            matchedExchangeIds: payload.exchanges.some((e) => e.id === mOldest.id) ? [mOldest.id] : [],
          })
        },
      },
    })
    expect(firstSweep).toBe('deferred')
    expect(batchSizes).toEqual([64, 6])
    expect(readState(db, 'chat_recall_forget_sweep_cursor_order')).toBeDefined()
    expect(hasPendingChatForgetSweep(db)).toBe(true)

    const resumedSweep = await sweepForgottenChatRadar(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt) {
          const payload = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1)) as { exchanges: Array<{ id: string }> }
          batchSizes.push(payload.exchanges.length)
          return JSON.stringify({
            matchedWatchIds: [],
            matchedCandidateIds: [],
            matchedExchangeIds: payload.exchanges.some((e) => e.id === mOldest.id) ? [mOldest.id] : [],
          })
        },
      },
    })
    expect(resumedSweep).toBe('swept')
    expect(batchSizes).toEqual([64, 6, 6])
    expect(hasPendingChatForgetSweep(db)).toBe(false)
    expect(readState(db, 'chat_recall_forget_sweep_cursor_order')).toBeUndefined()

    const maxSeq = Number(db.prepare('SELECT max(seq) AS s FROM messages WHERE session_id = ?').get(sessionId)?.s ?? 0)
    expect(recallContext(db, { sessionId, watermarkSeq: maxSeq, maxSettledOrder: maxSettledOrder(db) }, { query: 'ZephyrGate' })).toEqual([])
  })

  it('P2: rejects {} malformed and unknown-ID forget verifier replies fail-closed without unhiding watches', async () => {
    const dir = tempDir('hch-p2-strict-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - dayMs)
    const chatGrant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    createAmbientWatch(db, chatGrant, {
      title: 'Unrelated Rust Watch',
      ...planPublicSearch('topic', 'rust async trait')!,
    }, now - hourMs)
    const mMem = addHumanTurn(db, sessionId, '秘密项目 SecretOrb', now - 30 * 60_000)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: '跟进 SecretOrb 进度', sourceMessageIds: [mMem.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 20 * 60_000, redact: (t) => t, author: { kind: 'router' } })
    forgetMemoryItem(db, readMemory(db).items[0]!.id, now - 10_000)
    expect(ambientWatches(db, now)).toEqual([])

    const emptyReplyRes = await sweepForgottenChatRadar(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      channel: { async infer() { return '{}' } },
    })
    expect(emptyReplyRes).toBe('deferred')
    expect(ambientWatches(db, now)).toEqual([])
    expect(hasPendingChatForgetSweep(db)).toBe(true)

    const hallucinatedIdRes = await sweepForgottenChatRadar(db, {
      vault,
      now: () => now + 1000,
      shutdown: new AbortController().signal,
      channel: {
        async infer() {
          return JSON.stringify({
            matchedWatchIds: ['hallucinated-watch-id'],
            matchedCandidateIds: [],
            matchedExchangeIds: [],
          })
        },
      },
    })
    expect(hallucinatedIdRes).toBe('deferred')
    expect(ambientWatches(db, now + 1000)).toEqual([])
  })

  it('P3: enforces per-operation privacy guard filtering even when duplicate model-generated topicKey values collide', async () => {
    const dir = tempDir('hch-p3-opid-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - dayMs)

    const mForget = addHumanTurn(db, sessionId, '忘记 Zephyr 内部工具', now - 2 * hourMs)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: '跟踪 Zephyr 内部工具', sourceMessageIds: [mForget.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - hourMs, redact: (t) => t, author: { kind: 'router' } })
    forgetMemoryItem(db, readMemory(db).items[0]!.id, now - 30 * 60_000)

    const mAsk = addHumanTurn(db, sessionId, '请帮我盯一下 Nimbus 发布', now - 10 * 60_000)
    await runChatRadarDream(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('CHAT_FORGET_SWEEP')) {
            const payload = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1)) as {
              watches: Array<{ id: string; title: string }>
            }
            return JSON.stringify({
              matchedWatchIds: payload.watches.filter((w) => w.title.includes('Zephyr')).map((w) => w.id),
              matchedCandidateIds: [],
              matchedExchangeIds: [],
            })
          }
          return JSON.stringify({
            candidateUpserts: [
              {
                topicKey: 'shared-collision-key',
                title: 'Zephyr Tracker',
                anchor: 'Track Zephyr releases',
                entityKind: 'topic',
                entityId: 'Zephyr',
                publicSearchQuery: 'Zephyr releases',
                basis: 'explicit_tracking_request',
                shouldSaveInterestMemory: false,
                shouldTrackPublicWatch: true,
                evidenceMessageIds: [mAsk.id],
              },
              {
                topicKey: 'shared-collision-key',
                title: 'Nimbus Tracker',
                anchor: 'Track Nimbus releases',
                entityKind: 'topic',
                entityId: 'Nimbus',
                publicSearchQuery: 'Nimbus releases',
                basis: 'explicit_tracking_request',
                shouldSaveInterestMemory: false,
                shouldTrackPublicWatch: true,
                evidenceMessageIds: [mAsk.id],
              },
            ],
            resolutions: [],
          })
        },
      },
    })

    const dreamWatches = ambientWatches(db, now)
    expect(dreamWatches.map((w) => w.title)).toEqual(['Nimbus Tracker'])

    const mFast = addHumanTurn(db, sessionId, '也顺便盯下 Aurora', now + 1000, { reviewed: false })
    await runChatFastReview(db, {
      job: { id: 1, session_id: sessionId, from_seq: 0, to_seq: mFast.seq, trigger_reason: 'idle', lease_token: 1, invalid_replies: 0 },
      messages: [{ id: mFast.id, seq: mFast.seq, text: mFast.text, reply: '', suppressed: 0, replyBytes: 0, createdAtMs: now + 1000 }],
      memory: readMemory(db),
      events: [],
      thread: undefined,
      forgetRevision: 0,
      backlog: false,
    }, {
      vault,
      now: () => now + 2000,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) return '{"decision":"extract"}'
          if (prompt.startsWith('CHAT_FAST_RADAR_EXTRACT')) {
            return JSON.stringify({
              watches: [
                {
                  topicKey: 'fast-collision',
                  title: 'Zephyr Fast',
                  anchor: 'Track Zephyr fast',
                  entityKind: 'topic',
                  publicSearchQuery: 'Zephyr fast',
                  basis: 'explicit_tracking_request',
                  evidenceMessageIds: [mFast.id],
                },
                {
                  topicKey: 'fast-collision',
                  title: 'Aurora Fast',
                  anchor: 'Track Aurora releases',
                  entityKind: 'topic',
                  publicSearchQuery: 'Aurora releases',
                  basis: 'explicit_tracking_request',
                  evidenceMessageIds: [mFast.id],
                },
              ],
              resolutions: [],
            })
          }
          if (prompt.startsWith('CHAT_FORGET_SWEEP')) {
            const payload = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1)) as {
              watches: Array<{ id: string; title: string }>
            }
            return JSON.stringify({
              matchedWatchIds: payload.watches.filter((w) => w.title.includes('Zephyr')).map((w) => w.id),
              matchedCandidateIds: [],
              matchedExchangeIds: [],
            })
          }
          throw new Error('Unexpected prompt: ' + prompt.slice(0, 40))
        },
      },
    })
    expect(ambientWatches(db, now + 2000).map((w) => w.title).sort()).toEqual(['Aurora Fast', 'Nimbus Tracker'])
  })

  it('P4: never certifies pre-lock watches past an unguarded locked-vault forget using unrelated older guards', async () => {
    const dir = tempDir('hch-p4-locked-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - dayMs)
    const chatGrant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    // 1. Unrelated older unlocked forget creates guard at rev 2
    const mOlder = addHumanTurn(db, sessionId, '旧秘密 OlderSecret', now - 4 * hourMs)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: '旧秘密 OlderSecret', sourceMessageIds: [mOlder.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 3 * hourMs, redact: (t) => t, author: { kind: 'router' } })
    forgetMemoryItem(db, readMemory(db).items[0]!.id, now - 2 * hourMs)

    // Watch created before locked forget
    const preLockWatch = createAmbientWatch(db, chatGrant, {
      title: 'Pre-Lock Watch',
      ...planPublicSearch('topic', 'webassembly component model')!,
    }, now - hourMs)
    expect(preLockWatch.status).toBe('created')

    // 2. Locked-vault forget at rev 4 (skipTextGuard: true)
    const mLocked = addHumanTurn(db, sessionId, '锁库秘密 LockedSecret', now - 30 * 60_000)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: '锁库秘密 LockedSecret', sourceMessageIds: [mLocked.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 20 * 60_000, redact: (t) => t, author: { kind: 'router' } })
    forgetMemoryItem(db, readMemory(db).items[0]!.id, now - 10 * 60_000, { skipTextGuard: true })

    // Post-lock watch created after locked forget
    const postLockWatch = createAmbientWatch(db, chatGrant, {
      title: 'Post-Lock Watch',
      ...planPublicSearch('topic', 'sqlite wal performance')!,
    }, now - 5 * 60_000)
    expect(postLockWatch.status).toBe('created')

    // 3. Vault unlocks and sweep runs with ONLY the older guard present
    let sweepCalls = 0
    await sweepForgottenChatRadar(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      channel: {
        async infer() {
          sweepCalls++
          return JSON.stringify({ matchedWatchIds: [], matchedCandidateIds: [], matchedExchangeIds: [] })
        },
      },
    })
    // Pre-lock watch stays fail-closed hidden, while post-lock watch stays visible!
    expect(ambientWatches(db, now).map((w) => w.title)).toEqual(['Post-Lock Watch'])
    // Subsequent tick must NOT spin calling Hydrogen on uncertifiable pre-lock watch
    expect(hasPendingChatForgetSweep(db)).toBe(false)
    expect(sweepCalls).toBeLessThanOrEqual(1)
  })

  it('P5: purges overlapping dismissal metadata on forget so forgotten titles never leak via recentDismissals', async () => {
    const dir = tempDir('hch-p5-dismiss-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - dayMs)
    const chatGrant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    // Case A: Dismiss watch, then forget memory referencing same topic
    const watchA = createAmbientWatch(db, chatGrant, {
      title: 'Confidential-Alpha Tracker',
      ...planPublicSearch('topic', 'Confidential-Alpha')!,
    }, now - 2 * hourMs)
    expect(watchA.status).toBe('created')
    expect(changeWatch(db, watchA.watch!.id, now - hourMs)).toBe(true)
    expect(listRecentChatDismissals(db, now)).toHaveLength(1)

    const mMem = addHumanTurn(db, sessionId, '忘掉 Confidential-Alpha', now - 30 * 60_000)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Confidential-Alpha', sourceMessageIds: [mMem.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 20 * 60_000, redact: (t) => t, author: { kind: 'router' } })
    forgetMemoryItem(db, readMemory(db).items[0]!.id, now - 10 * 60_000)
    expect(listRecentChatDismissals(db, now)).toEqual([])

    // Case B: Existing dismissal row with paraphrase title is swept semantically when unrelated-text guard is forgotten
    recordChatWatchSuppression(db, 'dismiss', {
      fingerprint: 'ca-internal-alias',
      entityKey: 'topic:ca-internal-alias',
      titleHint: 'CA Internal Alias',
    }, now - 5 * 60_000)
    expect(listRecentChatDismissals(db, now)).toHaveLength(1)

    const mPara = addHumanTurn(db, sessionId, '忘掉 CA 内部代号', now - 2 * 60_000)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: '追踪 CA 内部代号', sourceMessageIds: [mPara.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 60_000, redact: (t) => t, author: { kind: 'router' } })
    forgetMemoryItem(db, readMemory(db).items[0]!.id, now)

    const sweepRes = await sweepForgottenChatRadar(db, {
      vault,
      now: () => now + 1000,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt) {
          const payload = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1)) as {
            candidates: Array<{ id: string }>
          }
          return JSON.stringify({
            matchedWatchIds: [],
            matchedCandidateIds: payload.candidates.filter((c) => c.id.startsWith('dismiss:')).map((c) => c.id),
            matchedExchangeIds: [],
          })
        },
      },
    })
    expect(sweepRes).toBe('swept')
    expect(listRecentChatDismissals(db, now + 1000)).toEqual([])
  })

  it('P6: excludes paused-period and suppressed assistant context from precedingAssistant in both slow and fast corpus', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - dayMs)
    const chatGrant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    // Pause chat radar, emit assistant message mentioning paused repo, then resume
    expect(changeAmbientGrant(db, chatGrant.id, { action: 'pause', grantGeneration: chatGrant.grantGeneration }, now - 4 * hourMs)).toBe(true)
    addHumanTurn(db, sessionId, '之前聊过什么', now - 3 * hourMs, {
      assistant: '我们刚讨论了 paused-org/secret-repo 的架构。',
    })
    const resumedGrant = getAmbientGrant(db, chatGrant.id)!
    expect(changeAmbientGrant(db, chatGrant.id, { action: 'enable', grantGeneration: resumedGrant.grantGeneration }, now - 2 * hourMs)).toBe(true)

    const mAfterResume = addHumanTurn(db, sessionId, '继续盯一下它吧', now - hourMs)
    const slowGroups = collectChatDreamCorpus(db, now)
    expect(slowGroups).toHaveLength(1)
    expect(slowGroups[0]!.messages).toHaveLength(1)
    expect(slowGroups[0]!.messages[0]!.precedingAssistant).toBe('')

    const fastCtx = listFastWindowContext(db, sessionId, [
      { id: mAfterResume.id, seq: mAfterResume.seq, createdAtMs: now - hourMs },
    ])
    expect(fastCtx.get(mAfterResume.id)?.precedingAssistant).toBe('')

    // Post-resume assistant turn that is later suppressed via forget must also be excluded
    const mSuppressedTurn = addHumanTurn(db, sessionId, 'post-resume private turn', now - 30 * 60_000, {
      assistant: 'post-resume-suppressed-org/repo details',
    })
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'post-resume-suppressed-org/repo', sourceMessageIds: [mSuppressedTurn.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 20 * 60_000, redact: (t) => t, author: { kind: 'router' } })
    forgetMemoryItem(db, readMemory(db).items[0]!.id, now - 10 * 60_000)

    const mFollowup = addHumanTurn(db, sessionId, '再帮我确认下', now - 5 * 60_000)
    const fastAfterForget = listFastWindowContext(db, sessionId, [
      { id: mFollowup.id, seq: mFollowup.seq, createdAtMs: now - 5 * 60_000 },
    ])
    expect(fastAfterForget.get(mFollowup.id)?.precedingAssistant).toBe('')
  })

  it('P7: preserves legacy stored public-search watches while keeping canonical planning and rejecting unsafe URLs', async () => {
    const legacyRepoWatch = {
      entityKind: 'repo' as const,
      entityId: 'acme/widget releases',
      queryTemplate: 'public_search' as const,
      publicSearchQuery: 'acme/widget releases',
      resolvedPublicQuery: 'https://api.github.com/search/repositories?q=acme%2Fwidget+releases&sort=updated&order=desc&per_page=3',
    }
    const resolvedRepo = resolvePublicQuery(legacyRepoWatch)!
    expect(resolvedRepo).toBeDefined()
    expect(matchesStoredPublicQuery(legacyRepoWatch, resolvedRepo)).toBe(true)

    const legacyPaperWatch = {
      entityKind: 'paper' as const,
      entityId: '2401.12345 methods',
      queryTemplate: 'public_search' as const,
      publicSearchQuery: '2401.12345 methods',
      resolvedPublicQuery: 'https://export.arxiv.org/api/query?search_query=all%3A2401.12345+AND+all%3Amethods&sortBy=lastUpdatedDate&sortOrder=descending&max_results=3',
    }
    const resolvedPaper = resolvePublicQuery(legacyPaperWatch)!
    expect(resolvedPaper).toBeDefined()
    expect(matchesStoredPublicQuery(legacyPaperWatch, resolvedPaper)).toBe(true)

    expect(planPublicSearch('repo', 'acme/widget')?.resolvedPublicQuery)
      .toBe('https://api.github.com/repos/acme/widget/releases/latest')
    expect(planPublicSearch('repo', 'acme/widget releases')?.entityId).toBe('acme/widget')
    expect(planPublicSearch('paper', '2401.12345 methods')?.entityId).toBe('2401.12345')

    const outbound = vi.fn(async (url: string) => {
      if (url.includes('/search/repositories')) {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(JSON.stringify({
            items: [{ full_name: 'acme/widget', html_url: 'https://github.com/acme/widget', description: 'Widget', private: false, updated_at: '2026-12-10T00:00:00Z' }],
          })),
        }
      }
      return { status: 404, headers: {}, body: Buffer.alloc(0) }
    })
    const lookup = publicLookup(outbound)
    await expect(lookup(legacyRepoWatch, new AbortController().signal, () => {})).resolves.toMatchObject({
      version: 'acme/widget',
    })

    // Negative security checks: arbitrary or unsafe URLs MUST still be denied!
    for (const unsafe of [
      { ...legacyRepoWatch, resolvedPublicQuery: 'https://evil.example/steal?q=acme/widget' },
      { ...legacyRepoWatch, resolvedPublicQuery: 'https://api.github.com/users/admin' },
      {
        entityKind: 'topic' as const,
        entityId: 'foo token=bar',
        queryTemplate: 'public_search' as const,
        publicSearchQuery: 'foo token=bar',
        resolvedPublicQuery: 'https://hn.algolia.com/api/v1/search_by_date?query=foo+token%3Dbar&tags=story&hitsPerPage=5',
      },
    ]) {
      await expect(lookup(unsafe, new AbortController().signal, () => {})).rejects.toThrow('ambient_public_query_denied')
    }
  })

  it('P8: keeps candidate status active when memory write is omitted, deduplicated, or rejected by budget', async () => {
    const dir = tempDir('hch-p8-mem-status-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - dayMs)

    const mOmitted = addHumanTurn(db, sessionId, '我喜欢研究 Zig 构建系统', now - 2 * hourMs)
    await runChatRadarDream(db, {
      vault,
      now: () => now - hourMs,
      shutdown: new AbortController().signal,
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'topic:zig-build',
              title: 'Zig Build System',
              anchor: 'User builds with Zig',
              entityKind: 'topic',
              entityId: 'zig build',
              publicSearchQuery: null,
              basis: 'independent_recurring_interest',
              shouldSaveInterestMemory: true,
              memoryCategory: 'preference',
              shouldTrackPublicWatch: false,
              evidenceMessageIds: [mOmitted.id],
            }],
            resolutions: [],
          })
        },
      },
    })
    const afterOmitted = listActiveChatCandidates(db, now - hourMs)
    expect(afterOmitted).toHaveLength(1)
    expect(afterOmitted[0]!.status).toBe('active')

    // Deduplicated memory edit also keeps candidate active, while genuine new write marks promoted_memory
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'preference', content: 'Prefer Zig build system' },
    ], { snapshotRevision: memoryRevision(db), now: now - 30 * 60_000, redact: (t) => t, author: { kind: 'router' } })

    const mDupAndReal = addHumanTurn(db, sessionId, '平时写代码用 Neovim，也关注 Zig', now - 10 * 60_000)
    await runChatRadarDream(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      channel: {
        async infer() {
          return JSON.stringify({
            candidateUpserts: [
              {
                topicKey: 'topic:zig-build',
                title: 'Zig Build System',
                anchor: 'User builds with Zig',
                entityKind: 'topic',
                entityId: 'zig build',
                publicSearchQuery: null,
                basis: 'independent_recurring_interest',
                shouldSaveInterestMemory: true,
                memoryFact: 'Prefer Zig build system',
                memoryCategory: 'preference',
                shouldTrackPublicWatch: false,
                evidenceMessageIds: [mDupAndReal.id],
              },
              {
                topicKey: 'topic:neovim-editor',
                title: 'Neovim Workflow',
                anchor: 'User edits code in Neovim',
                entityKind: 'topic',
                entityId: 'neovim',
                publicSearchQuery: null,
                basis: 'independent_recurring_interest',
                shouldSaveInterestMemory: true,
                memoryFact: '平时写代码主要使用 Neovim',
                memoryCategory: 'preference',
                shouldTrackPublicWatch: false,
                evidenceMessageIds: [mDupAndReal.id],
              },
            ],
            resolutions: [],
          })
        },
      },
    })
    const zigRow = db.prepare("SELECT status FROM chat_interest_candidates WHERE topic_key = 'topic:zig-build'").get() as { status: string }
    const nvimRow = db.prepare("SELECT status FROM chat_interest_candidates WHERE topic_key = 'topic:neovim-editor'").get() as { status: string }
    expect(zigRow.status).toBe('active')
    expect(nvimRow.status).toBe('promoted_memory')
  })

  it('P9: schedules independent Radar Dream retry when memory Dream succeeded while Radar Dream deferred', async () => {
    const dir = tempDir('hch-p9-retry-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - dayMs)

    let lastMsgId = ''
    for (let i = 0; i < 15; i++) {
      lastMsgId = addHumanTurn(db, sessionId, `长期兴趣讨论 ${i}: 关注 rust-lang/cargo`, now - hourMs + i * 1000).id
    }

    let memoryDreamCalls = 0
    let radarDreamCalls = 0
    let allowRadar = false
    const coordinator = createMemoryCoordinator(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      isIdle: () => true,
      publish() {},
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('Triage this window')) return '{"decision":"skip"}'
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) return '{"decision":"skip"}'
          if (prompt.startsWith('CHAT_RADAR_DREAM')) {
            radarDreamCalls++
            if (!allowRadar) return undefined
            return JSON.stringify({
              candidateUpserts: [{
                topicKey: 'repo:rust-lang/cargo',
                title: 'rust-lang/cargo',
                anchor: 'Track cargo releases',
                entityKind: 'repo',
                entityId: 'rust-lang/cargo',
                publicSearchQuery: 'rust-lang/cargo',
                basis: 'explicit_tracking_request',
                shouldSaveInterestMemory: false,
                shouldTrackPublicWatch: true,
                evidenceMessageIds: [lastMsgId],
              }],
              resolutions: [],
            })
          }
          memoryDreamCalls++
          return '{"operations":[]}'
        },
      },
    })
    cleanups.push(() => { void coordinator.close() })

    await coordinator.tickIdle()
    expect(memoryDreamCalls).toBe(1)
    expect(radarDreamCalls).toBe(2) // initial attempt + 1 retry -> deferred
    expect(ambientWatches(db, now)).toEqual([])
    expect(chatRadarDreamDue(db, now)).toBe(true)

    allowRadar = true
    await coordinator.tickIdle()
    expect(memoryDreamCalls).toBe(1)
    expect(radarDreamCalls).toBe(3)
    expect(ambientWatches(db, now).map((w) => w.entityId)).toEqual(['rust-lang/cargo'])
    expect(chatRadarDreamDue(db, now)).toBe(false)
  })

  it('S1: avoids destructive substring match ("I like apple pie" vs "apple") and preserves exact repo/paper matches', async () => {
    expect(exactGuardIdentityMatches('apple', ['I like apple pie'])).toBe(false)
    expect(exactGuardIdentityMatches('Apple silicon M5 news', ['I like apple pie'])).toBe(false)
    expect(exactGuardIdentityMatches('tokio-rs/tokio', ['关注 tokio-rs/tokio 异步运行时'])).toBe(true)
    expect(exactGuardIdentityMatches('2401.12345', ['追踪论文 arXiv:2401.12345v2'])).toBe(true)

    const dir = tempDir('hch-s1-apple-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - dayMs)
    const chatGrant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    createAmbientWatch(db, chatGrant, {
      title: 'apple',
      ...planPublicSearch('topic', 'apple')!,
    }, now - 2 * hourMs)

    const mPie = addHumanTurn(db, sessionId, 'I like apple pie', now - hourMs)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'preference', content: 'I like apple pie', sourceMessageIds: [mPie.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 30 * 60_000, redact: (t) => t, author: { kind: 'router' } })
    forgetMemoryItem(db, readMemory(db).items[0]!.id, now - 10_000)

    // Watch is fail-closed hidden pending Hydrogen verification, NOT erased by substring!
    const rawRow = db.prepare('SELECT title, forgotten_at_ms FROM watch_items WHERE entity_id = ?').get('apple') as {
      title: string; forgotten_at_ms: number | null
    }
    expect(rawRow).toEqual({ title: 'apple', forgotten_at_ms: null })

    const sweepRes = await sweepForgottenChatRadar(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt) {
          const payload = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1)) as {
            watches: Array<{ id: string; title: string }>
          }
          expect(payload.watches.some((w) => w.title === 'apple')).toBe(true)
          return JSON.stringify({ matchedWatchIds: [], matchedCandidateIds: [], matchedExchangeIds: [] })
        },
      },
    })
    expect(sweepRes).toBe('swept')
    expect(ambientWatches(db, now).map((w) => w.title)).toEqual(['apple'])
  })

  it('S2: bumps workerMemoryPrivacyRevision ONLY when sweep actually suppresses a watch or exchange', async () => {
    const dir = tempDir('hch-s2-privacy-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - dayMs)
    const chatGrant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    const mMem = addHumanTurn(db, sessionId, '秘密代号 OpalLeaf', now - 3 * hourMs)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: '调查 OpalLeaf', sourceMessageIds: [mMem.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 2 * hourMs, redact: (t) => t, author: { kind: 'router' } })
    forgetMemoryItem(db, readMemory(db).items[0]!.id, now - hourMs)

    const revAfterForget = workerMemoryPrivacyRevision(db)
    const mPara = addHumanTurn(db, sessionId, 'OL 进展如何', now - 2 * hourMs - 1000)
    settleContextEntry(db, sessionId, mPara.id, now - 2 * hourMs, 'exchange')

    // Clean no-op sweep with 0 matches must NOT bump privacy revision
    const wSafe = createAmbientWatch(db, chatGrant, {
      title: 'Safe Watch',
      ...planPublicSearch('topic', 'safe rust compiler')!,
    }, now - 30 * 60_000)
    expect(wSafe.status).toBe('created')

    const mMem2 = addHumanTurn(db, sessionId, '另一个秘密 Quartz', now - 20 * 60_000)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Quartz 内部代号', sourceMessageIds: [mMem2.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 15 * 60_000, redact: (t) => t, author: { kind: 'router' } })
    forgetMemoryItem(db, readMemory(db).items[0]!.id, now - 10 * 60_000)
    const revBeforeSweep = workerMemoryPrivacyRevision(db)
    expect(revBeforeSweep).toBeGreaterThan(revAfterForget)

    const noopRes = commitChatForgetSweep(db, {
      expectedForgetRevision: Number(readState(db, 'memory_revision') ?? 0),
      matchedWatchIds: [],
      matchedCandidateIds: [],
      matchedExchangeIds: [],
      checkedWatchIds: [wSafe.watch!.id],
      checkedCandidateIds: [],
      checkedExchanges: false,
      now: now - 5_000,
    })
    expect(noopRes).toEqual({ status: 'applied', privacyChanged: false })
    expect(workerMemoryPrivacyRevision(db)).toBe(revBeforeSweep)

    // Sweep that actually suppresses mPara MUST bump privacy revision and notify onPrivacyChanged
    const mMem3 = addHumanTurn(db, sessionId, '再忘掉 RubyBeacon', now - 4_000)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'RubyBeacon', sourceMessageIds: [mMem3.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 3_000, redact: (t) => t, author: { kind: 'router' } })
    forgetMemoryItem(db, readMemory(db).items[0]!.id, now - 2_000)
    const revBeforeMatch = workerMemoryPrivacyRevision(db)

    let privacyNotified = 0
    const matchedSweep = await sweepForgottenChatRadar(db, {
      vault,
      now: () => now,
      shutdown: new AbortController().signal,
      onPrivacyChanged() { privacyNotified++ },
      channel: {
        async infer() {
          return JSON.stringify({
            matchedWatchIds: [],
            matchedCandidateIds: [],
            matchedExchangeIds: [mPara.id],
          })
        },
      },
    })
    expect(matchedSweep).toBe('swept')
    expect(privacyNotified).toBe(1)
    expect(workerMemoryPrivacyRevision(db)).toBeGreaterThan(revBeforeMatch)
  })

  it('S3: enforces >= 3 messages in the SAME episode for deep_single_episode_investigation', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - 5 * dayMs)

    const mDay1 = addHumanTurn(db, sessionId, 'ep1 msg', now - 3 * dayMs)
    const mDay2 = addHumanTurn(db, sessionId, 'ep2 msg', now - 2 * dayMs)
    const mDay3 = addHumanTurn(db, sessionId, 'ep3 msg', now - dayMs)

    expect(passesChatPromotionBasis({
      basis: 'deep_single_episode_investigation',
      evidenceIds: [mDay1.id, mDay2.id, mDay3.id],
      episodeKeys: ['ep1', 'ep2', 'ep3'],
      episodeByMessageId: new Map([[mDay1.id, 'ep1'], [mDay2.id, 'ep2'], [mDay3.id, 'ep3']]),
      lastEvidenceAtMs: now - dayMs,
      now,
    })).toBe(false)

    expect(passesChatPromotionBasis({
      basis: 'deep_single_episode_investigation',
      evidenceIds: [mDay1.id, mDay2.id, mDay3.id],
      episodeKeys: ['ep1'],
      episodeByMessageId: new Map([[mDay1.id, 'ep1'], [mDay2.id, 'ep1'], [mDay3.id, 'ep1']]),
      lastEvidenceAtMs: now - dayMs,
      now,
    })).toBe(true)

    const snap = {
      chatGrantGeneration: getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!.grantGeneration,
      forgetRevision: 0,
      decisionRevision: 0,
      memoryRevision: memoryRevision(db),
      groups: collectChatDreamCorpus(db, now),
    }
    const plan = {
      ...planPublicSearch('topic', 'distributed consensus')!,
      kind: 'unanswered_question' as const,
      title: 'Distributed Consensus',
      userContextAnchor: 'Deep single episode check',
    }
    const res = commitChatRadarDream(db, snap, {
      candidates: [{
        topicKey: 'topic:distributed-consensus',
        title: 'Distributed Consensus',
        anchor: 'Deep single episode check',
        entityKind: 'topic',
        entityId: 'distributed consensus',
        publicSearchQuery: 'distributed consensus',
        basis: 'deep_single_episode_investigation',
        evidenceMessageIds: [mDay1.id, mDay2.id, mDay3.id],
        shouldSaveInterestMemory: false,
        shouldTrackPublicWatch: true,
        watchPlan: plan,
      }],
      memoryEdits: [],
      resolutions: [],
      now,
      redact: (t) => t,
    })
    expect(res.watchesCreated).toBe(0)
    expect(listActiveChatCandidates(db, now)).toHaveLength(1)
  })

  it('5.5: suppresses identical linked patrol fingerprints while allowing distinct new updates within 12h', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - dayMs)
    const sourceA = {
      connectorKind: 'composio' as const,
      accountId: 'gh-a',
      connectedAccountId: 'conn-gh-a',
      label: 'GitHub A',
      scope: 'github_stars_v1',
      scopeHint: 'GitHub',
      tools: { GITHUB_ACTIVITY_LIST_REPO_S_STARRED_BY_AUTHENTICATED_USER: 'v1' },
    }
    reconcileAmbientSources(db, [sourceA], now - dayMs)
    const extGrant = ambientGrants(db).find((g) => g.accountId === 'gh-a')!
    changeAmbientGrant(db, extGrant.id, { action: 'approve', grantGeneration: 1 }, now - dayMs, sourceA)

    const chatGrant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!
    const plan = planPublicSearch('repo', 'org/linked-repo')!
    const extGrantAfterApprove = getAmbientGrant(db, extGrant.id)!
    const wExt = createAmbientWatch(db, extGrantAfterApprove, { title: 'Ext Linked', ...plan }, now - 2 * hourMs)
    const wChat = createAmbientWatch(db, chatGrant, { title: 'Chat Linked', ...plan }, now - 2 * hourMs)
    expect(wExt.status).toBe('created')
    expect(wChat.status).toBe('created')

    db.prepare(`
      INSERT OR IGNORE INTO watch_links (
        from_watch_id, to_watch_id, from_grant_id, from_grant_generation,
        to_grant_id, to_grant_generation, reason, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, 'same_entity', ?)
    `).run(wChat.watch!.id, wExt.watch!.id, chatGrant.id, chatGrant.grantGeneration, extGrantAfterApprove.id, extGrantAfterApprove.grantGeneration, now - 2 * hourMs)

    const msg = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'assistant', text: '关注雷达 · release v1', turnId: null, localId: null, attachments: [], createdAtMs: now - hourMs,
    })
    db.prepare('INSERT INTO ambient_notices (message_id, watch_id, grant_generation, fingerprint) VALUES (?, ?, ?, ?)')
      .run(msg.id, wExt.watch!.id, extGrantAfterApprove.grantGeneration, 'fp-release-v1')

    expect(hasDuplicateLinkedPatrolNotice(db, wChat.watch!, 'fp-release-v1', now)).toBe(true)
    expect(hasDuplicateLinkedPatrolNotice(db, wChat.watch!, 'fp-release-v2', now)).toBe(false)
  })

  it('P0 #3: blocks suppressed candidates and forget-suppressed topics BEFORE applyMemoryEdits and upsertOrMergeChatWatch in BOTH Slow and Fast lanes', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - dayMs)
    changeAmbientGrant(db, CHAT_AMBIENT_GRANT_ID, { action: 'enable', grantGeneration: 1 }, now - dayMs)

    const m1 = addHumanTurn(db, sessionId, 'Mention suppressed topic and forgotten repo', now - hourMs)
    const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    // Seed a suppressed candidate
    db.prepare(`
      INSERT INTO chat_interest_candidates (
        id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
        evidence_message_ids_json, episode_keys_json, first_evidence_at_ms, last_evidence_at_ms,
        expires_at_ms, guard_checked_forget_revision, status, updated_at_ms
      ) VALUES (?, 'suppressed-topic', '', '', NULL, NULL, NULL, '[]', '[]', ?, ?, ?, 0, 'suppressed', ?)
    `).run(randomUUID(), now - dayMs, now - dayMs, now + dayMs, now - dayMs)

    recordChatWatchSuppression(db, 'forget', {
      fingerprint: 'forgotten-org/private-repo',
      entityKey: 'repo:forgotten-org/private-repo',
    }, now - hourMs)

    const slowPlan = planPublicSearch('repo', 'suppressed/repo')!
    const slowCommit = commitChatRadarDream(db, {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: 0,
      decisionRevision: Number(readState(db, 'chat_radar_decision_revision') ?? 0),
      memoryRevision: memoryRevision(db),
      groups: [{
        sessionId,
        title: null,
        cwd: null,
        fromSeq: 0,
        toSeq: m1.seq,
        messages: [{
          id: m1.id,
          seq: m1.seq,
          createdAtMs: now - hourMs,
          date: '2026-12-17',
          episodeKey: `${sessionId}:2026-12-17:0`,
          human: m1.text,
          precedingAssistant: '',
          replyAssistant: '',
        }],
      }],
    }, {
      candidates: [{
        topicKey: 'suppressed-topic',
        title: 'Suppressed Topic Resurrection',
        anchor: 'Should not write memory or watch',
        entityKind: 'repo',
        entityId: 'suppressed/repo',
        publicSearchQuery: 'suppressed/repo',
        basis: 'explicit_tracking_request',
        evidenceMessageIds: [m1.id],
        shouldSaveInterestMemory: true,
        shouldTrackPublicWatch: true,
        watchPlan: { ...slowPlan, kind: 'pain_point_watch', title: 'Suppressed Topic Resurrection', userContextAnchor: 'Should not write' },
        memoryEdit: {
          op: 'add',
          bucket: 'memory',
          category: 'ongoing_fact',
          content: 'Resurrected suppressed topic memory',
          sourceMessageIds: [m1.id],
        },
      }],
      memoryEdits: [],
      resolutions: [],
      now,
      redact: (t) => t,
    })

    expect(slowCommit.status).toBe('committed')
    expect(slowCommit.memoriesApplied).toBe(0)
    expect(slowCommit.watchesCreated).toBe(0)
    expect(readMemory(db).items).toEqual([])
    expect(ambientWatches(db, now)).toEqual([])

    // Fast lane must block BOTH suppressed candidate AND forget-suppressed query BEFORE upsertOrMergeChatWatch
    const fastCommit = commitChatFastWatches(db, {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: 0,
      decisionRevision: Number(readState(db, 'chat_radar_decision_revision') ?? 0),
    }, {
      watches: [
        {
          topicKey: 'suppressed-topic',
          basis: 'explicit_tracking_request',
          plan: { ...slowPlan, kind: 'pain_point_watch', title: 'Suppressed Fast Watch', userContextAnchor: 'Blocked' },
          evidenceMessageIds: [m1.id],
          lastEvidenceAtMs: now - hourMs,
          episodeKeys: [`${sessionId}:2026-12-17:0`],
        },
        {
          topicKey: 'new-key-for-forgotten-repo',
          basis: 'explicit_tracking_request',
          plan: {
            ...planPublicSearch('repo', 'forgotten-org/private-repo')!,
            kind: 'pain_point_watch',
            title: 'Benign Fast Title',
            userContextAnchor: 'Blocked by forget suppression',
          },
          evidenceMessageIds: [m1.id],
          lastEvidenceAtMs: now - hourMs,
          episodeKeys: [`${sessionId}:2026-12-17:0`],
        },
      ],
      resolutions: [],
      now,
    })

    expect(fastCommit.status).toBe('committed')
    expect(fastCommit.watchesCreated).toBe(0)
    expect(ambientWatches(db, now)).toEqual([])
  })

  it('P0 #4: defers on locked Vault before first redaction and pre-commit, validates EVERY active guard, and propagates stopReason on sweep preemption', async () => {
    const dir = tempDir('hch-p0-4-vault-guard-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - dayMs)
    changeAmbientGrant(db, CHAT_AMBIENT_GRANT_ID, { action: 'enable', grantGeneration: 1 }, now - dayMs)

    // 1. Vault locked before first redaction in Slow & Fast -> deferred without model calls or watermark advance
    const lockedDir = tempDir('hch-p0-4-locked-')
    writeFileSync(join(lockedDir, 'vault.enc'), '{}')
    const lockedVault = createVaultStore(lockedDir, join(lockedDir, 'missing.keys.json'))
    expect(lockedVault.status().status).toBe('locked')

    const m1 = addHumanTurn(db, sessionId, 'Track tokio-rs/tokio', now - 2 * hourMs)
    const slowLockedRes = await runChatRadarDream(db, {
      vault: lockedVault,
      now: () => now - hourMs,
      shutdown: new AbortController().signal,
      channel: { async infer() { throw new Error('Must not call model when vault is locked') } },
    })
    expect(slowLockedRes).toBe('deferred')
    expect(db.prepare('SELECT radar_dreamed_through_seq FROM memory_review_watermarks WHERE session_id = ?').get(sessionId)?.radar_dreamed_through_seq).toBe(0)

    expect(enqueueChatFastRadarJob(db, { sessionId, seqStart: 0, seqEnd: m1.seq, now: now - hourMs })).toBe(true)
    const fastLockedJob = claimChatFastRadarJob(db, now - hourMs)!
    const fastLockedRes = await runChatFastRadarJob(db, fastLockedJob, {
      vault: lockedVault,
      now: () => now - hourMs,
      shutdown: new AbortController().signal,
      channel: { async infer() { throw new Error('Must not call model when vault is locked') } },
    })
    expect(fastLockedRes.status).toBe('deferred')
    expect(fastLockedRes.reason).toBe('vault_locked')
    expect(ambientWatches(db, now)).toEqual([])

    // 2. Per-guard validation: 2 active guards where guard #2 redacts completely to [已隐藏] -> verification_unavailable
    const dynamicSecretGuard = 'VaultedSecretPhraseXYZ'
    const mGuardA = addHumanTurn(db, sessionId, 'Remember I like Rust', now - 90 * 60_000)
    const mGuardB = addHumanTurn(db, sessionId, `Remember ${dynamicSecretGuard}`, now - 80 * 60_000)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'preference', content: 'Likes Rust', sourceMessageIds: [mGuardA.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: dynamicSecretGuard, sourceMessageIds: [mGuardB.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 70 * 60_000, redact: (t) => t, author: { kind: 'router' } })

    const activeItems = readMemory(db).items
    for (const item of activeItems) {
      forgetMemoryItem(db, item.id, now - 60 * 60_000)
    }

    // Seed an unchecked chat watch so sweepForgottenChatRadarDetailed has pending work to verify
    const sweepWatch = createAmbientWatch(
      db,
      getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!,
      { title: 'Pending Sweep Watch', ...planPublicSearch('topic', 'pending sweep topic')! },
      now - 55 * 60_000,
    ).watch!
    db.prepare('UPDATE watch_items SET guard_checked_forget_revision = 0 WHERE id = ?').run(sweepWatch.id)

    const perGuardFilter = await filterWatchPlansAgainstForgetGuards(db, {
      vault,
      credentials: [dynamicSecretGuard],
      now: () => now - 50 * 60_000,
      shutdown: new AbortController().signal,
      channel: { async infer() { throw new Error('Must not call model when any guard redacts to empty/[已隐藏]') } },
    }, [{
      key: 'op:0',
      isWatch: true,
      title: 'tokio-rs/tokio',
      anchor: 'Track tokio',
      entityKind: 'repo',
      entityId: 'tokio-rs/tokio',
      publicSearchQuery: 'tokio-rs/tokio',
    }], [], Number(db.prepare('SELECT max(forget_revision) AS rev FROM forgotten_memory_guards').get()?.rev ?? 0))
    expect(perGuardFilter.status).toBe('verification_unavailable')
    if (perGuardFilter.status === 'verification_unavailable') {
      expect(perGuardFilter.reason).toBe('guards_unreadable')
    }

    // 3. Recheck Fix #7: sweepForgottenChatRadarDetailed propagates stopReason='preempted'
    const preemptSweep = await sweepForgottenChatRadarDetailed(db, {
      vault,
      now: () => now - 40 * 60_000,
      shutdown: new AbortController().signal,
      channel: {
        async infer() {
          throw new MemoryPreempted('foreground_active')
        },
      },
    })
    expect(preemptSweep).toEqual({ status: 'deferred', stopReason: 'preempted' })

    // 3b. filterGuardedEdits failure -> Slow returns 'deferred' and does NOT advance watermark
    const mEditFail = addHumanTurn(db, sessionId, 'Save my ongoing private note about Zeta', now - 35 * 60_000)
    const beforeWm = Number(db.prepare('SELECT radar_dreamed_through_seq FROM memory_review_watermarks WHERE session_id = ?').get(sessionId)?.radar_dreamed_through_seq ?? 0)
    const slowGuardFailRes = await runChatRadarDream(db, {
      vault,
      now: () => now - 34 * 60_000,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('You are a backend memory unlearning safety verifier')) {
            return undefined // causes filterGuardedEdits to throw MemoryModelUnavailable -> verification_unavailable
          }
          return JSON.stringify({
            candidateUpserts: [{
              topicKey: 'zeta-private',
              title: 'Zeta Private',
              anchor: 'Zeta anchor',
              entityKind: null,
              entityId: null,
              publicSearchQuery: null,
              basis: 'explicit_tracking_request',
              shouldSaveInterestMemory: true,
              memoryFact: 'Ongoing note about Zeta',
              memoryCategory: 'ongoing_fact',
              shouldTrackPublicWatch: false,
              evidenceMessageIds: [mEditFail.id],
            }],
            resolutions: [],
          })
        },
      },
    })
    expect(slowGuardFailRes).toBe('deferred')
    expect(db.prepare('SELECT radar_dreamed_through_seq FROM memory_review_watermarks WHERE session_id = ?').get(sessionId)?.radar_dreamed_through_seq).toBe(beforeWm)
    expect(readMemory(db).items).toEqual([])

    // 4. Recheck Fix #4: Fast Lane re-checks vault lock immediately BEFORE commit (after guard check returns)
    db.prepare('UPDATE forgotten_memory_guards SET cleared_at_ms = ?').run(now - 30 * 60_000)
    let lockState: 'ready' | 'locked' = 'ready'
    const flippingVault = {
      ...vault,
      status() {
        return lockState === 'ready' ? vault.status() : { status: 'locked' as const, records: [] }
      },
    }
    const mFlip = addHumanTurn(db, sessionId, 'Please watch astral-sh/uv releases', now - 20 * 60_000, { reviewed: false })
    const flipRes = await runChatFastReview(db, {
      job: { id: 1, session_id: sessionId, from_seq: mGuardB.seq, to_seq: mFlip.seq, trigger_reason: 'idle', lease_token: 1, invalid_replies: 0 },
      messages: [{ id: mFlip.id, seq: mFlip.seq, text: mFlip.text, reply: '', suppressed: 0, replyBytes: 0, createdAtMs: now - 20 * 60_000 }],
      memory: readMemory(db),
      events: [],
      thread: undefined,
      forgetRevision: 0,
      backlog: false,
    }, {
      vault: flippingVault,
      now: () => now - 10 * 60_000,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) return '{"decision":"extract"}'
          if (prompt.startsWith('CHAT_FAST_RADAR_EXTRACT')) {
            // Vault locks right after extract/before commit!
            lockState = 'locked'
            return JSON.stringify({
              watches: [{
                topicKey: 'repo:astral-sh/uv',
                title: 'astral-sh/uv',
                anchor: 'Track uv releases',
                entityKind: 'repo',
                publicSearchQuery: 'astral-sh/uv',
                basis: 'explicit_tracking_request',
                evidenceMessageIds: [mFlip.id],
              }],
              resolutions: [],
            })
          }
          throw new Error('Unexpected prompt: ' + prompt.slice(0, 40))
        },
      },
    })
    expect(flipRes).toBe(0)
    expect(ambientWatches(db, now)).toEqual([])
  })

  it('P0 #5 + P1 #4: enforces UUID lease CAS, async commitChatForgetSweep fencing, single-tx atomicity, and partial-window trimming to superseded', async () => {
    const dir = tempDir('hch-p0-5-fast-queue-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - dayMs)
    changeAmbientGrant(db, CHAT_AMBIENT_GRANT_ID, { action: 'enable', grantGeneration: 1 }, now - dayMs)

    const m1 = addHumanTurn(db, sessionId, 'Track rust-lang/rust releases', now - 3 * hourMs, { assistant: 'Noted.' })
    const m2 = addHumanTurn(db, sessionId, 'Also check golang/go', now - 2 * hourMs)
    expect(enqueueChatFastRadarJob(db, { sessionId, seqStart: 0, seqEnd: m2.seq, now: now - hourMs })).toBe(true)

    // 1. Lease expiry CAS rejects complete/release/failOrRetry and commitChatFastWatches
    const claimed1 = claimChatFastRadarJob(db, now - hourMs)!
    expect(claimed1.id).toMatch(/^[0-9a-f-]{36}$/u)
    expect(claimed1.leaseToken).toMatch(/^[0-9a-f-]{36}$/u)

    const expiredNow = claimed1.leaseUntilMs + 1
    expect(completeChatFastRadarJob(db, claimed1, 'completed', expiredNow)).toBe(false)
    expect(releaseChatFastRadarJob(db, claimed1, expiredNow)).toBe(false)
    expect(failOrRetryChatFastRadarJob(db, claimed1, expiredNow)).toBe('lost')

    const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!
    const expiredCommit = commitChatFastWatches(db, {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: 0,
      decisionRevision: readChatRadarDecisionRevision(db),
      privacyRevision: readChatForgetSweepPrivacyRevision(db),
    }, {
      watches: [{
        topicKey: 'repo:rust-lang/rust',
        basis: 'explicit_tracking_request',
        plan: {
          ...planPublicSearch('repo', 'rust-lang/rust')!,
          kind: 'pain_point_watch',
          title: 'rust-lang/rust',
          userContextAnchor: 'Track rust',
        },
        evidenceMessageIds: [m1.id],
        lastEvidenceAtMs: now - 3 * hourMs,
        episodeKeys: [`${sessionId}:2026-12-17:0`],
      }],
      resolutions: [],
      now: expiredNow,
      fastJobLease: { id: claimed1.id, leaseToken: claimed1.leaseToken },
    })
    expect(expiredCommit.status).toBe('stale')
    expect(ambientWatches(db, expiredNow)).toEqual([])

    // Re-claim gets a fresh UUID lease_token (zero ABA)
    const claimed2 = claimChatFastRadarJob(db, expiredNow)!
    expect(claimed2.id).toBe(claimed1.id)
    expect(claimed2.leaseToken).not.toBe(claimed1.leaseToken)

    // 2. Async commitChatForgetSweep fences running jobs & bumps privacyRevision
    const mMem = addHumanTurn(db, sessionId, 'Forget me project', now - 90 * 60_000)
    commitMemoryEdits(db, [{
      op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Forget me project', sourceMessageIds: [mMem.id],
    }], { snapshotRevision: memoryRevision(db), now: now - 80 * 60_000, redact: (t) => t, author: { kind: 'router' } })
    const memId = readMemory(db).items[0]!.id
    // Seed a chat watch and suppress it via async commitChatForgetSweep (skipTextGuard=false, no sync match)
    const seedW = createAmbientWatch(db, grant, { title: 'Async Swept Watch', ...planPublicSearch('topic', 'async-swept')! }, now - 75 * 60_000).watch!
    forgetMemoryItem(db, memId, now - 70 * 60_000, { skipTextGuard: true })
    const asyncSweep = commitChatForgetSweep(db, {
      expectedForgetRevision: Number(db.prepare('SELECT max(revision) AS r FROM memory_events').get()?.r ?? 0),
      matchedWatchIds: [seedW.id],
      matchedCandidateIds: [],
      matchedExchangeIds: [],
      checkedWatchIds: [seedW.id],
      checkedCandidateIds: [],
      now: expiredNow + 1000,
    })
    expect(asyncSweep).toEqual({ status: 'applied', privacyChanged: true })
    const jobAfterSweep = db.prepare('SELECT status, lease_token FROM chat_fast_radar_jobs WHERE id = ?').get(claimed2.id) as {
      status: string; lease_token: string | null
    }
    expect(jobAfterSweep).toEqual({ status: 'pending', lease_token: null })

    // 3. Partial-window trimming: if Slow advances past all human messages (leaving only trailing assistant seq), job becomes superseded!
    const trailingAssistant = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'assistant', text: 'Trailing assistant reply', turnId: null, localId: null, attachments: [], createdAtMs: now - 10 * 60_000,
    })
    db.prepare('DELETE FROM chat_fast_radar_jobs').run()
    expect(enqueueChatFastRadarJob(db, { sessionId, seqStart: 0, seqEnd: trailingAssistant.seq, now: now - 5 * 60_000 })).toBe(true)
    const maxHumanSeq = Number(db.prepare("SELECT max(seq) AS s FROM messages WHERE session_id = ? AND role = 'user'").get(sessionId)?.s ?? 0)
    reconcileChatFastRadarJobsThroughSeq(db, sessionId, maxHumanSeq, now)
    const trimmedJob = db.prepare('SELECT status, lease_token FROM chat_fast_radar_jobs WHERE session_id = ? ORDER BY created_at_ms DESC LIMIT 1')
      .get(sessionId) as { status: string; lease_token: string | null }
    expect(trimmedJob).toEqual({ status: 'superseded', lease_token: null })

    // 4. Partial-window trimming with remaining human message narrows seq_start cleanly
    const m3 = addHumanTurn(db, sessionId, 'Human 3', now - 4 * 60_000)
    const m4 = addHumanTurn(db, sessionId, 'Human 4', now - 3 * 60_000)
    expect(enqueueChatFastRadarJob(db, { sessionId, seqStart: maxHumanSeq, seqEnd: m4.seq, now: now - 2 * 60_000 })).toBe(true)
    reconcileChatFastRadarJobsThroughSeq(db, sessionId, m3.seq, now - 60_000)
    const narrowed = db.prepare('SELECT seq_start, seq_end, status FROM chat_fast_radar_jobs WHERE session_id = ? AND status = ?')
      .get(sessionId, 'pending') as { seq_start: number; seq_end: number; status: string }
    expect(narrowed).toEqual({ seq_start: m3.seq, seq_end: m4.seq, status: 'pending' })

    // 5. Sync cascadeForgetChatRadarSync fences a running Fast job; and Fast Watch Guard failure defers with 60s backoff
    const runningToFence = claimChatFastRadarJob(db, now)!
    const mG = addHumanTurn(db, sessionId, 'Guard subject Zeta', now + 1000)
    commitMemoryEdits(db, [{
      op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Guard subject Zeta', sourceMessageIds: [mG.id],
    }], { snapshotRevision: memoryRevision(db), now: now + 2000, redact: (t) => t, author: { kind: 'router' } })
    forgetMemoryItem(db, readMemory(db).items[0]!.id, now + 3000)
    expect(db.prepare('SELECT status, lease_token FROM chat_fast_radar_jobs WHERE id = ?').get(runningToFence.id))
      .toEqual({ status: 'pending', lease_token: null })

    const claimedForGuardFail = claimChatFastRadarJob(db, now + 3500)!
    const guardFailRes = await runChatFastRadarJob(db, claimedForGuardFail, {
      vault,
      now: () => now + 4000,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) return '{"decision":"extract"}'
          if (prompt.startsWith('CHAT_FAST_RADAR_EXTRACT')) {
            return JSON.stringify({
              watches: [{
                topicKey: 'repo:denoland/deno',
                title: 'denoland/deno',
                anchor: 'Track deno',
                entityKind: 'repo',
                publicSearchQuery: 'denoland/deno',
                basis: 'explicit_tracking_request',
                evidenceMessageIds: [m4.id],
              }],
              resolutions: [],
            })
          }
          if (prompt.startsWith('CHAT_FORGET_SWEEP')) return undefined
          throw new Error('Unexpected prompt: ' + prompt.slice(0, 40))
        },
      },
    })
    expect(guardFailRes.status).toBe('deferred')
    const retriedRow = db.prepare('SELECT status, retry_count, next_attempt_at_ms FROM chat_fast_radar_jobs WHERE id = ?')
      .get(claimedForGuardFail.id) as { status: string; retry_count: number; next_attempt_at_ms: number }
    expect(retriedRow).toEqual({ status: 'pending', retry_count: 1, next_attempt_at_ms: now + 4000 + 60_000 })

    // Pause clears pending/running jobs and prevents new enqueue
    const grantNow = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!
    expect(changeAmbientGrant(db, CHAT_AMBIENT_GRANT_ID, { action: 'pause', grantGeneration: grantNow.grantGeneration }, now + 5000)).toBe(true)
    expect(db.prepare("SELECT count(*) AS cnt FROM chat_fast_radar_jobs WHERE status IN ('pending', 'running')").get()?.cnt).toBe(0)
    expect(enqueueChatFastRadarJob(db, { sessionId, seqStart: m4.seq, seqEnd: mG.seq, now: now + 6000 })).toBe(false)
    // Drain returns done immediately when paused
    const drainPaused = await drainChatFastRadarJobs(db, {
      vault,
      now: () => now + 6000,
      shutdown: new AbortController().signal,
      channel: { async infer() { throw new Error('Should not infer when paused') } },
    })
    expect(drainPaused).toEqual({ processed: 0, watchesCreated: 0, inferredWatchesCreated: 0, stopReason: 'done' })
  })

  it('Stage 5 P0 #1 + P1 #3 + P1 #4: blocks raw Fast publicSearchQuery suppression before normalization, defers gate_skip on locked Vault, and validates all guards before exact-match or filterGuardedEdits', async () => {
    const dir = tempDir('hch-stage5-fixes-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - dayMs)
    changeAmbientGrant(db, CHAT_AMBIENT_GRANT_ID, { action: 'enable', grantGeneration: 1 }, now - dayMs)

    // 1. P0 #1: Raw publicSearchQuery ('acme/widget releases') hits forget suppression BEFORE normalization to 'acme/widget'
    recordChatWatchSuppression(db, 'forget', {
      fingerprint: 'acme/widget releases',
      entityKey: 'repo:acme/widget releases',
    }, now - hourMs)

    const mRaw = addHumanTurn(db, sessionId, 'Please watch acme/widget releases', now - 30 * 60_000, { reviewed: false })
    const rawFastRes = await runChatFastReview(db, {
      job: { id: 1, session_id: sessionId, from_seq: 0, to_seq: mRaw.seq, trigger_reason: 'idle', lease_token: 1, invalid_replies: 0 },
      messages: [{ id: mRaw.id, seq: mRaw.seq, text: mRaw.text, reply: '', suppressed: 0, replyBytes: 0, createdAtMs: now - 30 * 60_000 }],
      memory: readMemory(db),
      events: [],
      thread: undefined,
      forgetRevision: 0,
      backlog: false,
    }, {
      vault,
      now: () => now - 20 * 60_000,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) return '{"decision":"extract"}'
          if (prompt.startsWith('CHAT_FAST_RADAR_EXTRACT')) {
            return JSON.stringify({
              watches: [{
                topicKey: 'repo:acme/widget',
                title: 'Safe Display Title',
                anchor: 'Track widget',
                entityKind: 'repo',
                publicSearchQuery: 'acme/widget releases',
                basis: 'explicit_tracking_request',
                evidenceMessageIds: [mRaw.id],
              }],
              resolutions: [],
            })
          }
          throw new Error('Unexpected prompt: ' + prompt.slice(0, 40))
        },
      },
    })
    expect(rawFastRes).toBe(0)
    expect(ambientWatches(db, now)).toEqual([])

    // 2. P1 #3: Vault locks during Hydrogen gate call before decision='skip' -> persistent Fast job is deferred, NOT completed
    const mSkip = addHumanTurn(db, sessionId, 'Casual hello world', now - 15 * 60_000)
    expect(enqueueChatFastRadarJob(db, { sessionId, seqStart: mRaw.seq, seqEnd: mSkip.seq, now: now - 10 * 60_000 })).toBe(true)
    const skipJob = claimChatFastRadarJob(db, now - 10 * 60_000)!
    let skipLockState: 'ready' | 'locked' = 'ready'
    const skipLockVault = {
      ...vault,
      status() {
        return skipLockState === 'ready' ? vault.status() : { status: 'locked' as const, records: [] }
      },
    }
    const skipRes = await runChatFastRadarJob(db, skipJob, {
      vault: skipLockVault,
      now: () => now - 9 * 60_000,
      shutdown: new AbortController().signal,
      channel: {
        async infer(_tier, prompt) {
          if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) {
            skipLockState = 'locked'
            return '{"decision":"skip"}'
          }
          throw new Error('Unexpected prompt: ' + prompt.slice(0, 40))
        },
      },
    })
    expect(skipRes.status).toBe('deferred')
    expect(skipRes.reason).toBe('vault_locked')
    expect(db.prepare('SELECT status, next_attempt_at_ms FROM chat_fast_radar_jobs WHERE id = ?').get(skipJob.id))
      .toEqual({ status: 'pending', next_attempt_at_ms: now - 9 * 60_000 + 60_000 })

    // 3. P1 #4: Unreadable guard fails closed BEFORE filterGuardedEdits AND BEFORE exact-match filtering (both filterWatchPlansAgainstForgetGuards & sweepForgottenChatRadarDetailed)
    const secretGuardText = 'TopSecretProjectOmega'
    const mMem = addHumanTurn(db, sessionId, `Remember ${secretGuardText}`, now - 4 * 60_000)
    commitMemoryEdits(db, [{
      op: 'add', bucket: 'memory', category: 'ongoing_fact', content: secretGuardText, sourceMessageIds: [mMem.id],
    }], { snapshotRevision: memoryRevision(db), now: now - 3 * 60_000, redact: (t) => t, author: { kind: 'router' } })
    const item = readMemory(db).items[0]!
    forgetMemoryItem(db, item.id, now - 2 * 60_000)

    const sweepWatch = createAmbientWatch(
      db,
      getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!,
      { title: secretGuardText, ...planPublicSearch('topic', secretGuardText)! },
      now - 90_000,
    ).watch!
    db.prepare('UPDATE watch_items SET guard_checked_forget_revision = 0 WHERE id = ?').run(sweepWatch.id)

    const earlyFilterRes = await filterWatchPlansAgainstForgetGuards(db, {
      vault,
      credentials: [secretGuardText],
      now: () => now,
      shutdown: new AbortController().signal,
      channel: { async infer() { throw new Error('Must NOT call filterGuardedEdits or guard model when guard redacts to [已隐藏]') } },
    }, [{
      key: 'op:0',
      isWatch: true,
      title: secretGuardText, // would have matched exact guard if exact-match ran first!
      anchor: 'Track',
      entityKind: 'topic',
      entityId: secretGuardText,
      publicSearchQuery: secretGuardText,
    }], [{
      key: 'op:0',
      edit: { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Unrelated private note', sourceMessageIds: [mMem.id] },
    }], Number(db.prepare('SELECT max(forget_revision) AS rev FROM forgotten_memory_guards').get()?.rev ?? 0))
    expect(earlyFilterRes.status).toBe('verification_unavailable')
    if (earlyFilterRes.status === 'verification_unavailable') {
      expect(earlyFilterRes.reason).toBe('guards_unreadable')
    }

    const earlySweepRes = await sweepForgottenChatRadarDetailed(db, {
      vault,
      credentials: [secretGuardText],
      now: () => now,
      shutdown: new AbortController().signal,
      channel: { async infer() { throw new Error('Must NOT call sweep model when guard redacts to [已隐藏]') } },
    })
    expect(earlySweepRes).toEqual({ status: 'deferred', stopReason: 'deferred' })
    // Watch must NOT have been partially updated/certified because guard validation failed before exact-match filtering!
    expect(db.prepare('SELECT guard_checked_forget_revision FROM watch_items WHERE id = ?').get(sweepWatch.id))
      .toEqual({ guard_checked_forget_revision: 0 })
  })
})
