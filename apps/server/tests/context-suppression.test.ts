import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ambientGrants, changeAmbientGrant, getAmbientGrant, reconcileAmbientSources } from '../src/db/ambient.ts'
import type { AmbientSource } from '../src/db/ambient.ts'
import {
  ambientWatches,
  claimAmbientWatch,
  commitAmbientCheck,
  commitAmbientPage,
  createAmbientWatch,
  watchInterval,
} from '../src/db/ambient-watch.ts'
import { eraseForgottenWatchRow } from '../src/db/ambient-watch-chat.ts'
import { cascadeForgetChatRadarSync } from '../src/db/chat-dream-radar.ts'
import { maxSettledOrder, recordWorkerHandoff, settleContextEntry } from '../src/db/context-archive.ts'
import { advanceCheckpointByExchange, hotExchanges } from '../src/db/context-checkpoint.ts'
import { freezeHistory } from '../src/db/context-history.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { memoryRevision, recordHumanMemoryMessage } from '../src/db/memory-items.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { CHAT_AMBIENT_GRANT_ID } from '../src/db/migration-chat-dream-radar.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readTaskContext } from '../src/db/primary-read.ts'
import { claimTask, completeTask, insertTask, storeTurnInput } from '../src/db/primary-tasks.ts'
import { routerHandoffs } from '../src/db/router-context.ts'
import { listRouterAmbientExposures } from '../src/db/router-ambient.ts'
import { readRouterBinding, settleRouterDelivery } from '../src/db/router-sessions.ts'
import { insertMessage, insertTimelineMessage } from '../src/db/sessions.ts'
import { readRecentPrimaryExchanges } from '../src/db/subsession-supervisor.ts'
import { createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { planPublicSearch } from '../src/services/ambient-query.ts'
import { gatewaySessionCache } from '../src/services/gateway-session-cache.ts'
import { createRouterContinuation } from '../src/services/router-continuation.ts'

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

function addArchivedExchange(
  db: ReturnType<typeof openDatabase>,
  sessionId: string,
  userText: string,
  assistantText: string,
  createdAtMs: number,
  options?: { withWorker?: boolean },
) {
  const userMessageId = randomUUID()
  const turnId = randomUUID()
  insertTimelineMessage(db, {
    id: userMessageId,
    sessionId,
    role: 'user',
    text: userText,
    turnId: null,
    localId: null,
    attachments: [],
    createdAtMs,
  })
  db.prepare(`
    INSERT INTO turns (id, session_id, user_message_id, source, title, execution_status, run_epoch, started_at_ms, ended_at_ms)
    VALUES (?, ?, ?, 'router', 'chat', 'completed', 'epoch-1', ?, ?)
  `).run(turnId, sessionId, userMessageId, createdAtMs, createdAtMs + 500)
  db.prepare('UPDATE messages SET turn_id = ? WHERE id = ?').run(turnId, userMessageId)
  recordHumanMemoryMessage(db, userMessageId)
  const assistantMessageId = randomUUID()
  insertTimelineMessage(db, {
    id: assistantMessageId,
    sessionId,
    role: 'assistant',
    text: assistantText,
    turnId,
    localId: null,
    attachments: [],
    createdAtMs: createdAtMs + 500,
  })
  let workerTurnId: string | null = null
  if (options?.withWorker) {
    workerTurnId = randomUUID()
    db.prepare(`
      INSERT INTO turns (id, session_id, user_message_id, parent_turn_id, source, title, execution_status, run_epoch, started_at_ms, ended_at_ms)
      VALUES (?, ?, ?, ?, 'worker', ?, 'completed', 'epoch-1', ?, ?)
    `).run(workerTurnId, sessionId, userMessageId, turnId, `Worker for ${userText}`, createdAtMs + 100, createdAtMs + 400)
    insertTimelineMessage(db, {
      id: randomUUID(),
      sessionId,
      role: 'assistant',
      text: `Worker result for ${userText}: ${assistantText}`,
      turnId: workerTurnId,
      localId: null,
      attachments: [],
      createdAtMs: createdAtMs + 400,
    })
    recordWorkerHandoff(db, workerTurnId, createdAtMs + 400)
  }
  settleContextEntry(db, sessionId, userMessageId, createdAtMs + 500)
  return { userMessageId, assistantMessageId, turnId, workerTurnId }
}

describe('Fix 3.1 forget suppression across cold history, supervisor, handoffs, checkpoints, and task threads', () => {
  it('excludes forgotten exchanges and suppressed patrol notices before LIMIT while keeping unrelated items intact', () => {
    const now = Date.parse('2026-12-16T12:00:00Z')
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - 86_400_000)
    const chatGrant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    // Seed 14 unrelated exchanges + 1 forgotten exchange (most recent) + 1 unrelated exchange after it
    const unrelatedIds: string[] = []
    for (let i = 0; i < 14; i++) {
      const ex = addArchivedExchange(
        db,
        sessionId,
        `unrelated question ${i}`,
        `unrelated answer ${i}`,
        now - 100_000 + i * 1000,
        i === 13 ? { withWorker: true } : undefined,
      )
      unrelatedIds.push(ex.userMessageId)
    }
    const forgottenEx = addArchivedExchange(
      db,
      sessionId,
      'cobalt-secret-alpha deployment key',
      'cobalt-secret-alpha is stored in vault-x',
      now - 50_000,
      { withWorker: true },
    )
    const tailEx = addArchivedExchange(
      db,
      sessionId,
      'unrelated latest question',
      'unrelated latest answer',
      now - 40_000,
    )

    // Seed 2 watches with patrol notices in messages & ambient_notices
    const forgottenWatch = createAmbientWatch(db, chatGrant, {
      title: 'cobalt-secret-alpha releases',
      ...planPublicSearch('topic', 'cobalt-secret-alpha')!,
    }, now - 30_000).watch!
    const keptWatch = createAmbientWatch(db, chatGrant, {
      title: 'unrelated-kept-topic',
      ...planPublicSearch('topic', 'unrelated kept topic')!,
    }, now - 30_000).watch!
    db.prepare('UPDATE watch_items SET next_check_at_ms = ? WHERE id IN (?, ?)').run(now + 1_000_000, forgottenWatch.id, keptWatch.id)

    for (const [wId, text, tOffset] of [
      [forgottenWatch.id, '关注雷达 · cobalt-secret-alpha 新动态', -20_000],
      [keptWatch.id, '关注雷达 · unrelated-kept-topic 更新', -15_000],
    ] as const) {
      db.prepare('UPDATE watch_items SET next_check_at_ms = ?, last_checked_at_ms = NULL WHERE id = ?').run(now + tOffset, wId)
      const c1 = claimAmbientWatch(db, now + tOffset, 1)!
      expect(c1.watch.id).toBe(wId)
      commitAmbientCheck(db, c1, now + tOffset, sessionId, {
        snapshot: { version: 'v1', text: 'base' },
        fingerprint: 'fp1-' + wId,
      })
      db.prepare('UPDATE watch_items SET next_check_at_ms = ?, last_checked_at_ms = NULL WHERE id = ?').run(now + tOffset + 1000, wId)
      const c2 = claimAmbientWatch(db, now + tOffset + 1000, 1)!
      expect(c2.watch.id).toBe(wId)
      commitAmbientCheck(db, c2, now + tOffset + 1000, sessionId, {
        snapshot: { version: 'v2', text: 'updated' },
        fingerprint: 'fp2-' + wId,
        text,
      })
      db.prepare('UPDATE watch_items SET next_check_at_ms = ? WHERE id = ?').run(now + 1_000_000, wId)
    }

    // Forget forgottenEx via cascadeForgetChatRadarSync and erase forgottenWatch via eraseForgottenWatchRow
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'cobalt-secret-alpha detail', sourceMessageIds: [forgottenEx.userMessageId] },
    ], { snapshotRevision: memoryRevision(db), now: now - 10_000, redact: (t) => t, author: { kind: 'dream' } })
    const memId = String(db.prepare('SELECT id FROM memory_items WHERE content LIKE ?').get('%cobalt-secret-alpha%')?.id)
    forgetMemoryItem(db, memId, now - 5_000)
    cascadeForgetChatRadarSync(db, {
      forgottenItemIds: [memId],
      forgottenMessageIds: [forgottenEx.userMessageId],
      guardTexts: ['cobalt-secret-alpha'],
      revision: 1,
      now: now - 5_000,
    })
    eraseForgottenWatchRow(db, forgottenWatch.id, now - 5_000)

    // Probe freezeHistory with a fresh dummy router turn at the end
    const probeMsg = insertMessage(db, {
      id: randomUUID(),
      sessionId,
      turnId: null,
      localId: 'probe-1',
      role: 'user',
      text: '当前进度如何',
      attachments: [],
      createdAtMs: now,
    })
    const probeTurn = insertTask(db, {
      id: randomUUID(),
      sessionId,
      userMessageId: probeMsg.id,
      source: 'router',
      title: 'probe',
      inputWatermarkSeq: probeMsg.seq,
      memoryRevision: memoryRevision(db),
      runEpoch: 'epoch-1',
      now,
    })
    storeTurnInput(db, probeTurn, {
      instruction: '当前进度如何',
      attachmentIds: [],
      desktop: false,
      allowDesktop: false,
      allowWorkbenchTools: false,
    })

    const frozen = freezeHistory(db, probeTurn)
    const historyJoined = frozen.history.map((m) => m.text).join('\n')
    expect(historyJoined).not.toContain('cobalt-secret-alpha')
    expect(historyJoined).toContain('unrelated latest question')
    expect(historyJoined).toContain('unrelated-kept-topic')
    // Ensure unrelated older exchanges fill up the hot window even though forgottenEx was excluded BEFORE LIMIT
    expect(frozen.history.some((m) => m.text.includes('unrelated question 13'))).toBe(true)
    expect(frozen.recentWorkers.map((w) => w.id)).not.toContain(forgottenEx.workerTurnId)
    expect(frozen.recentWorkers.some((w) => w.title.includes('unrelated question 13'))).toBe(true)

    // readRecentPrimaryExchanges excludes forgottenEx BEFORE LIMIT
    const recentPrimary = readRecentPrimaryExchanges(db, sessionId, 2)
    expect(recentPrimary).toHaveLength(2)
    expect(recentPrimary.map((r) => r.userText)).toEqual(['unrelated question 13', 'unrelated latest question'])

    // routerHandoffs excludes forgotten worker handoff while keeping unrelated worker handoff
    const settled = maxSettledOrder(db)
    const handoffs = routerHandoffs(db, sessionId, probeMsg.seq, settled, { seq: 0, settled: 0 }, true)
    expect(handoffs.map((h) => h.workerTurnId)).not.toContain(forgottenEx.workerTurnId)
    expect(handoffs.some((h) => h.conclusion.includes('unrelated question 13'))).toBe(true)

    // task-thread inheritedContext filters forgotten messages & suppressed patrol notices out of preceding/answer while keeping unrelated items
    const threadRes = transaction(db, () => createTaskThreadInTransaction(db, sessionId, {
      localId: 'tt-1',
      text: 'check status',
      fromMessageId: probeMsg.id,
    }, {
      now,
      runEpoch: 'epoch-1',
      maxPromptBytes: 1_000_000,
    }, { key: 'k-tt-1' }))
    expect(threadRes.result).toBe('created')
    const rawInherited = String(db.prepare('SELECT inherited_context FROM task_threads WHERE session_id = ?').get(
      threadRes.result === 'created' ? threadRes.taskThread.sessionId : '',
    )?.inherited_context)
    expect(rawInherited).not.toContain('cobalt-secret-alpha')
    expect(rawInherited).toContain('unrelated latest question')
    expect(rawInherited).toContain('unrelated-kept-topic')

    // advanceCheckpointByExchange folds older unrelated exchanges without ever folding forgottenEx
    advanceCheckpointByExchange(db, sessionId, now)
    const ckpt = db.prepare('SELECT summary FROM context_checkpoints WHERE session_id = ?').get(sessionId) as { summary?: string } | undefined
    expect(ckpt?.summary ?? '').not.toContain('cobalt-secret-alpha')
    expect(ckpt?.summary ?? '').toContain('unrelated question 0')
  })

  it('invalidates pre-existing context_checkpoints and resets folded_in_checkpoint for non-suppressed entries when forgetting folded items', () => {
    const now = Date.parse('2026-12-16T12:00:00Z')
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - 86_400_000)
    const chatGrant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    // Create 15 exchanges so the oldest 3 fold into context_checkpoints
    const oldKeep = addArchivedExchange(db, sessionId, 'old keep msg', 'old keep reply', now - 200_000)
    const oldForget = addArchivedExchange(db, sessionId, 'folded-secret-beta', 'folded-secret-beta reply', now - 190_000)

    // Also create a patrol notice that gets folded into checkpoint
    const noticeWatch = createAmbientWatch(db, chatGrant, {
      title: 'folded-notice-gamma',
      ...planPublicSearch('topic', 'folded-notice-gamma')!,
    }, now - 185_000).watch!
    db.prepare('UPDATE watch_items SET next_check_at_ms = ?, last_checked_at_ms = NULL WHERE id = ?').run(now - 184_000, noticeWatch.id)
    const c1 = claimAmbientWatch(db, now - 184_000, 1)!
    commitAmbientCheck(db, c1, now - 184_000, sessionId, {
      snapshot: { version: 'v1', text: 'base' },
      fingerprint: 'fp-g-1',
    })
    db.prepare('UPDATE watch_items SET next_check_at_ms = ?, last_checked_at_ms = NULL WHERE id = ?').run(now - 183_000, noticeWatch.id)
    const c2 = claimAmbientWatch(db, now - 183_000, 1)!
    const noticeRes = commitAmbientCheck(db, c2, now - 183_000, sessionId, {
      snapshot: { version: 'v2', text: 'updated' },
      fingerprint: 'fp-g-2',
      text: '关注雷达 · folded-notice-gamma 新进展',
    })!

    for (let i = 0; i < hotExchanges + 2; i++) {
      addArchivedExchange(db, sessionId, `newer keep ${i}`, `newer reply ${i}`, now - 150_000 + i * 1000)
    }

    advanceCheckpointByExchange(db, sessionId, now - 50_000)
    const ckptBefore = db.prepare('SELECT summary FROM context_checkpoints WHERE session_id = ?').get(sessionId) as { summary: string }
    expect(ckptBefore.summary).toContain('folded-secret-beta')
    expect(ckptBefore.summary).toContain('folded-notice-gamma')
    expect(ckptBefore.summary).toContain('old keep msg')

    // 1. Forget oldForget via cascadeForgetChatRadarSync -> clears stale checkpoint and resets non-suppressed folded_in_checkpoint
    cascadeForgetChatRadarSync(db, {
      forgottenItemIds: [],
      forgottenMessageIds: [oldForget.userMessageId],
      guardTexts: ['folded-secret-beta'],
      revision: 1,
      now: now - 10_000,
    })
    expect(db.prepare('SELECT 1 FROM context_checkpoints WHERE session_id = ?').get(sessionId)).toBeUndefined()
    expect(db.prepare('SELECT folded_in_checkpoint FROM archived_exchanges WHERE user_message_id = ?').get(oldKeep.userMessageId))
      .toEqual({ folded_in_checkpoint: 0 })

    // Re-advance checkpoint cleanly without folded-secret-beta, then forget the folded patrol notice watch!
    advanceCheckpointByExchange(db, sessionId, now - 5_000)
    const ckptMid = db.prepare('SELECT summary FROM context_checkpoints WHERE session_id = ?').get(sessionId) as { summary: string }
    expect(ckptMid.summary).not.toContain('folded-secret-beta')
    expect(ckptMid.summary).toContain('folded-notice-gamma')

    eraseForgottenWatchRow(db, noticeWatch.id, now)
    expect(db.prepare('SELECT 1 FROM context_checkpoints WHERE session_id = ?').get(sessionId)).toBeUndefined()
    expect(db.prepare('SELECT folded_in_checkpoint FROM archived_exchanges WHERE user_message_id = ?').get(oldKeep.userMessageId))
      .toEqual({ folded_in_checkpoint: 0 })
    expect(db.prepare('SELECT suppressed_at_ms FROM ambient_notices WHERE message_id = ?').get(noticeRes.message!.id))
      .toEqual({ suppressed_at_ms: now })
  })
})

describe('Fix 3.2 router-continuation logical clock isolation', () => {
  it('uses injected logical now() for watch expiry and privacy checks when virtual clock is 6 months earlier than host Date.now()', async () => {
    const dir = tempDir('hch-router-clock-')
    // 6 months earlier than real Date.now()
    let virtualNow = Date.now() - 180 * 86_400_000
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, virtualNow)

    const sourceA: AmbientSource = {
      connectorKind: 'composio',
      accountId: 'github-clock',
      connectedAccountId: 'conn-clock',
      label: 'GitHub Clock',
      scope: 'github_stars_v1',
      scopeHint: 'GitHub Stars',
      tools: { GITHUB_ACTIVITY_LIST_REPO_S_STARRED_BY_AUTHENTICATED_USER: 'v1' },
    }
    reconcileAmbientSources(db, [sourceA], virtualNow)
    const grant = ambientGrants(db).find((g) => g.accountId === 'github-clock')!
    expect(changeAmbientGrant(db, grant.id, { action: 'approve', grantGeneration: 1 }, virtualNow, sourceA)).toBe(true)

    // Watch expires 30 days after virtualNow (~150 days BEFORE real Date.now()!)
    commitAmbientPage(db, getAmbientGrant(db, grant.id)!, {
      cursor: '{"after":1}',
      objects: [{
        id: 'gh-clock-1',
        version: 'v1',
        summary: 'Clock watch',
        question: {
          ...planPublicSearch('repo', 'org/clock-lib')!,
          kind: 'unanswered_question',
          title: 'Clock Lib',
          userContextAnchor: 'Track releases',
          approvalStatus: 'approved',
        },
      }],
    }, virtualNow)
    const watch = ambientWatches(db, virtualNow).find((w) => w.sourceGrantId === grant.id)!
    expect(watch.expiresAtMs).toBeLessThan(Date.now())

    const cache = await gatewaySessionCache(db, dir, {
      path: ':memory:',
      token: '',
      launch: { cwd: dir, executable: process.execPath, args: [], home: dir, fakeAgy: { scenarioPath: '', gateDir: dir, dumpPath: '' } },
    })
    const invalidated: Array<{ homeScope?: string; reason?: string }> = []
    cache.registerRouterInvalidator(async (homeScope, reason) => {
      invalidated.push({ homeScope, reason })
    })
    const platform = { cwd: dir, backend: 'local' as const, fingerprint: 'fp-clock', available: () => true, hasResident: () => true }
    const continueTurn = createRouterContinuation(db, { cache, platform, vault, now: () => virtualNow })
    const epoch = randomUUID()

    const msg1 = admitPrimaryMessage(db, sessionId, { localId: 'c1', text: 'first turn' }, {
      now: virtualNow + 1000, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes: 1_000_000,
    })
    if (msg1.result !== 'created') throw new Error(msg1.result)
    const turn1 = claimTask(db, sessionId, 'router', epoch, virtualNow + 1001)!
    let homeScope = ''
    const status1 = await continueTurn(turn1, readTaskContext(db, turn1), new AbortController().signal, [], false, async ({ continuation, valid }) => {
      expect(valid()).toBe(true)
      homeScope = continuation.scope.homeScope
      continuation.activated?.('p-clock', 1)
      continuation.beforePrompt({ sessionId: 'agy-clock', providerVersion: '1', model: 'm', thought: 'low', processId: 'p-clock', processGeneration: 1 })
      expect(valid()).toBe(true)
      continuation.captured({ outcome: 'completed', calls: [{ rowid: 1, inputTotal: 100, output: 20 }], acp: { input: 100, output: 20, read: 0 } } as never)
      continuation.settled(true, true)
      return 'completed'
    })
    expect(status1).toBe('completed')
    settleRouterDelivery(db, turn1, 'completed')
    completeTask(db, turn1, 'completed', virtualNow + 1010, null, { text: 'ok1', attachments: [] })
    expect(listRouterAmbientExposures(db, homeScope).map((e) => e.watchId)).toEqual([watch.id])

    // Ambient privacy callback must NOT invalidate warm router when virtualNow is still before watch.expiresAtMs
    cache.ambientChanged()
    expect(invalidated).toEqual([])
    expect(readRouterBinding(db, sessionId)?.status).toBe('ready')

    // Turn 2 reuses the exact same homeScope without rebuilding
    virtualNow += 60_000
    const msg2 = admitPrimaryMessage(db, sessionId, { localId: 'c2', text: 'second turn' }, {
      now: virtualNow, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes: 1_000_000,
    })
    if (msg2.result !== 'created') throw new Error(msg2.result)
    const turn2 = claimTask(db, sessionId, 'router', epoch, virtualNow + 1)!
    const status2 = await continueTurn(turn2, readTaskContext(db, turn2), new AbortController().signal, [], false, async ({ continuation, valid }) => {
      expect(valid()).toBe(true)
      expect(continuation.scope.homeScope).toBe(homeScope)
      expect(continuation.scope.sessionId).toBe('agy-clock')
      continuation.activated?.('p-clock', 2)
      continuation.beforePrompt({ sessionId: 'agy-clock', providerVersion: '1', model: 'm', thought: 'low', processId: 'p-clock', processGeneration: 2 })
      continuation.captured({ outcome: 'completed', calls: [{ rowid: 2, inputTotal: 150, output: 20 }], acp: { input: 150, output: 20, read: 0 } } as never)
      continuation.settled(true, true)
      return 'completed'
    })
    expect(status2).toBe('completed')
    settleRouterDelivery(db, turn2, 'completed')
    completeTask(db, turn2, 'completed', virtualNow + 10, null, { text: 'ok2', attachments: [] })
  })
})
