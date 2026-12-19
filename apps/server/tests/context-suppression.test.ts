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
import {
  anyForgottenSessionMessageIds,
  archivedExchangeExclusionSql,
  batchHasForgottenOrSuppressedMemberSql,
  classifyArchivedExchangeContamination,
  contaminatedSteerRootSql,
  forgottenSourceExclusionSql,
  isSharedBatchAssistantSuppressed,
  isWorkerHandoffContaminated,
  suppressedSharedBatchReplyFilter,
  workerHandoffExclusionSql,
} from '../src/db/context-suppression.ts'
import { cascadeForgetChatRadarSync } from '../src/db/chat-dream-radar.ts'
import { maxSettledOrder, recordWorkerHandoff, settleContextEntry } from '../src/db/context-archive.ts'
import { advanceCheckpointByExchange, hotExchanges } from '../src/db/context-checkpoint.ts'
import { freezeHistory } from '../src/db/context-history.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { isMessageWhollyForgotten } from '../src/db/memory-forget-chain.ts'
import { memoryRevision, recordHumanMemoryMessage } from '../src/db/memory-items.ts'
import {
  createAttemptTelemetryBuffer,
  mergeAttemptTelemetryBuffer,
  recordClippedHumanMessages,
} from '../src/memory-pipeline-telemetry.ts'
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

describe('W0 shared partial-forget, batch, and consumed-steer suppression helpers', () => {
  it('enforces forgottenSourceExclusionSql with VIEW present, JOIN fallback, source_user_message_id, and fail-closed missing tables', () => {
    const now = Date.parse('2026-12-18T12:00:00Z')
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - 86_400_000)

    const partialEx = addArchivedExchange(db, sessionId, 'Keep zsh and forget secret Obsidian-77', 'Reply A', now - 10_000)
    const legacyEx = addArchivedExchange(db, sessionId, 'Legacy single-column forgotten message', 'Reply B', now - 8_000)
    const cleanEx = addArchivedExchange(db, sessionId, 'Completely clean message', 'Reply C', now - 6_000)

    // Partial forget: active item + forgotten item both cite partialEx.userMessageId
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'preference', factKey: 'shell', content: 'Uses zsh', sourceMessageIds: [partialEx.userMessageId] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'secret', content: 'Obsidian-77', sourceMessageIds: [partialEx.userMessageId] },
    ], { snapshotRevision: memoryRevision(db), now: now - 5_000, redact: (t) => t, author: { kind: 'reviewer', sessionId } })
    const secretItemId = String(db.prepare("SELECT id FROM memory_items WHERE fact_key = 'secret'").get()?.id)
    forgetMemoryItem(db, secretItemId, now - 4_000)

    // Legacy forgotten item with only source_user_message_id (no memory_item_sources link)
    db.prepare(`
      INSERT INTO memory_items (id, handle, category, fact_key, content, status, source_user_message_id, created_revision, retired_revision, created_at_ms, updated_at_ms)
      VALUES ('legacy-forgotten-item', NULL, 'ongoing_fact', 'legacy_key', '[forgotten]', 'forgotten', ?, 1, 2, ?, ?)
    `).run(legacyEx.userMessageId, now - 4_000, now - 4_000)

    // 1. With forgotten_memory_sources VIEW present
    const withViewSql = forgottenSourceExclusionSql(db, 'e.user_message_id')
    expect(withViewSql).toContain('forgotten_memory_sources')
    const visibleWithView = db.prepare(`
      SELECT e.user_message_id FROM archived_exchanges e
      WHERE e.session_id = ? ${withViewSql}
      ORDER BY e.user_seq ASC
    `).all(sessionId).map((r) => String(r.user_message_id))
    expect(visibleWithView).toEqual([cleanEx.userMessageId])

    // 2. Drop VIEW -> fallback JOIN on memory_item_sources + memory_items
    db.exec('DROP VIEW forgotten_memory_sources')
    const fallbackSql = forgottenSourceExclusionSql(db, 'e.user_message_id')
    expect(fallbackSql).toContain('memory_item_sources')
    const visibleFallback = db.prepare(`
      SELECT e.user_message_id FROM archived_exchanges e
      WHERE e.session_id = ? ${fallbackSql}
      ORDER BY e.user_seq ASC
    `).all(sessionId).map((r) => String(r.user_message_id))
    expect(visibleFallback).toEqual([cleanEx.userMessageId])

    // 3. Drop memory_item_sources -> fail-closed 'AND 1 = 0'
    db.exec('DROP TABLE memory_item_sources')
    const failClosedSql = forgottenSourceExclusionSql(db, 'e.user_message_id')
    expect(failClosedSql).toBe('AND 1 = 0')
    const visibleFailClosed = db.prepare(`
      SELECT e.user_message_id FROM archived_exchanges e
      WHERE e.session_id = ? ${failClosedSql}
    `).all(sessionId)
    expect(visibleFailClosed).toEqual([])
  })

  it('returns Set<string> from anyForgottenSessionMessageIds catching partially forgotten messages while leaving isMessageWhollyForgotten intact', () => {
    const now = Date.parse('2026-12-18T12:00:00Z')
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - 86_400_000)

    const partialMsg = insertTimelineMessage(db, {
      id: randomUUID(),
      sessionId,
      role: 'user',
      text: 'Likes green tea and secret Amber-19',
      turnId: null,
      localId: null,
      attachments: [],
      createdAtMs: now - 10_000,
    })
    recordHumanMemoryMessage(db, partialMsg.id)
    const cleanMsg = insertTimelineMessage(db, {
      id: randomUUID(),
      sessionId,
      role: 'user',
      text: 'Clean preference',
      turnId: null,
      localId: null,
      attachments: [],
      createdAtMs: now - 8_000,
    })
    recordHumanMemoryMessage(db, cleanMsg.id)

    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'preference', factKey: 'tea', content: 'Likes green tea', sourceMessageIds: [partialMsg.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'amber', content: 'Amber-19', sourceMessageIds: [partialMsg.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 5_000, redact: (t) => t, author: { kind: 'reviewer', sessionId } })
    const amberId = String(db.prepare("SELECT id FROM memory_items WHERE fact_key = 'amber'").get()?.id)
    // Add a guard whose content_digest differs from partialMsg.text so isMessageWhollyForgotten treats it as partial forget
    forgetMemoryItem(db, amberId, now - 4_000)
    db.prepare(`
      INSERT INTO forgotten_memory_guards (id, head_item_id, bucket, category, redacted_guard_text, content_digest, forget_revision, created_at_ms)
      VALUES (?, ?, 'memory', 'ongoing_fact', 'Amber-19', 'different-digest', 1, ?)
    `).run(randomUUID(), amberId, now - 4_000)

    expect(isMessageWhollyForgotten(db, partialMsg.id, partialMsg.text)).toBe(false)
    const forgottenSet = anyForgottenSessionMessageIds(db, sessionId)
    expect(forgottenSet).toBeInstanceOf(Set)
    expect(forgottenSet.has(partialMsg.id)).toBe(true)
    expect(forgottenSet.has(cleanMsg.id)).toBe(false)

    // Fail-closed when forget provenance tables are dropped
    db.exec('DROP VIEW forgotten_memory_sources; DROP TABLE memory_item_sources')
    const failClosedSet = anyForgottenSessionMessageIds(db, sessionId)
    expect(failClosedSet.has(partialMsg.id)).toBe(true)
    expect(failClosedSet.has(cleanMsg.id)).toBe(true)
  })

  it('suppresses shared batch assistant replies via turns.user_message_id even when reply_id was reset after desktop takeover', () => {
    const now = Date.parse('2026-12-18T12:00:00Z')
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - 86_400_000)

    const u1 = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'user', text: 'Batch follower with secret Opal-88',
      turnId: null, localId: null, attachments: [], createdAtMs: now - 20_000,
    })
    const u2 = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'user', text: 'Batch leader clean prompt',
      turnId: null, localId: null, attachments: [], createdAtMs: now - 19_500,
    })
    const u3 = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'user', text: 'Unrelated standalone prompt',
      turnId: null, localId: null, attachments: [], createdAtMs: now - 15_000,
    })
    recordHumanMemoryMessage(db, u1.id)
    recordHumanMemoryMessage(db, u2.id)
    recordHumanMemoryMessage(db, u3.id)

    const t1 = randomUUID()
    const tLeader = randomUUID()
    const tWorkerPaused = randomUUID()
    const tWorkerResumed = randomUUID()
    const tClean = randomUUID()

    db.prepare(`
      INSERT INTO turns (id, session_id, user_message_id, source, title, execution_status, run_epoch, started_at_ms, ended_at_ms)
      VALUES
        (?, ?, ?, 'router', 'f', 'completed', 'epoch-1', ?, ?),
        (?, ?, ?, 'router', 'l', 'completed', 'epoch-1', ?, ?),
        (?, ?, ?, 'worker', 'w1', 'completed', 'epoch-1', ?, ?),
        (?, ?, ?, 'worker', 'w2', 'completed', 'epoch-1', ?, ?),
        (?, ?, ?, 'router', 'c', 'completed', 'epoch-1', ?, ?)
    `).run(
      t1, sessionId, u1.id, now - 20_000, now - 19_900,
      tLeader, sessionId, u2.id, now - 19_500, now - 18_000,
      tWorkerPaused, sessionId, u2.id, now - 19_000, now - 18_500,
      tWorkerResumed, sessionId, u2.id, now - 18_400, now - 18_000,
      tClean, sessionId, u3.id, now - 15_000, now - 14_500,
    )
    db.prepare('UPDATE messages SET turn_id = ? WHERE id = ?').run(t1, u1.id)
    db.prepare('UPDATE messages SET turn_id = ? WHERE id = ?').run(tLeader, u2.id)
    db.prepare('UPDATE messages SET turn_id = ? WHERE id = ?').run(tClean, u3.id)

    // Desktop takeover recovery resets router_batches.reply_id = NULL, leaving tWorkerResumed.user_message_id = u2.id
    db.prepare('INSERT INTO router_batches (leader_id, high_seq, max_settled_order, prompt_started, reply_id) VALUES (?, ?, 1, 1, NULL)')
      .run(tLeader, u2.seq)
    db.prepare('INSERT INTO router_batch_members (turn_id, message_id, leader_id, seq) VALUES (?, ?, ?, ?), (?, ?, ?, ?)')
      .run(t1, u1.id, tLeader, u1.seq, tLeader, u2.id, tLeader, u2.seq)

    const aResumed = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'assistant', text: 'Resumed batch reply mentioning Opal-88',
      turnId: tWorkerResumed, localId: null, attachments: [], createdAtMs: now - 18_000,
    })
    const aClean = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'assistant', text: 'Clean unrelated reply',
      turnId: tClean, localId: null, attachments: [], createdAtMs: now - 14_500,
    })

    // Archive exchanges & worker handoffs for the batch and clean turn
    db.prepare(`
      INSERT INTO archived_exchanges (user_message_id, session_id, user_seq, settled_seq, settled_order, entry_kind, user_excerpt, attachment_summary, assistant_excerpt, worker_turn_id, report_names, settled_at_ms)
      VALUES
        (?, ?, ?, ?, 1, 'exchange', 'Batch follower with secret Opal-88', '', '', ?, '[]', ?),
        (?, ?, ?, ?, 2, 'exchange', 'Batch leader clean prompt', 'opal-report.pdf', 'Resumed batch reply mentioning Opal-88', ?, '["opal-report.pdf"]', ?),
        (?, ?, ?, ?, 3, 'exchange', 'Unrelated standalone prompt', '', 'Clean unrelated reply', NULL, '[]', ?)
    `).run(
      u1.id, sessionId, u1.seq, aResumed.seq, tWorkerResumed, now - 18_000,
      u2.id, sessionId, u2.seq, aResumed.seq, tWorkerResumed, now - 18_000,
      u3.id, sessionId, u3.seq, aClean.seq, now - 14_500,
    )
    db.prepare(`
      INSERT INTO worker_handoffs (worker_turn_id, session_id, origin_user_message_id, settled_seq, settled_order, status, headline, key_facts, created_at_ms)
      VALUES (?, ?, ?, ?, 2, 'completed', 'Batch worker', 'Processed Opal-88', ?)
    `).run(tWorkerResumed, sessionId, u2.id, aResumed.seq, now - 18_000)

    // Partially forget follower u1
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'opal', content: 'Opal-88', sourceMessageIds: [u1.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 5_000, redact: (t) => t, author: { kind: 'dream' } })
    const opalId = String(db.prepare("SELECT id FROM memory_items WHERE fact_key = 'opal'").get()?.id)
    forgetMemoryItem(db, opalId, now - 4_000)

    // Recheck Fix #2: assistant reply on resumed worker turn (reply_id = NULL) MUST be suppressed via turns.user_message_id!
    expect(isSharedBatchAssistantSuppressed(db, aResumed.id)).toBe(true)
    expect(isSharedBatchAssistantSuppressed(db, aClean.id)).toBe(false)

    const visibleAssistants = db.prepare(`
      SELECT a.id FROM messages a
      WHERE a.session_id = ? AND a.role = 'assistant'
      ${suppressedSharedBatchReplyFilter(db, 'a')}
    `).all(sessionId).map((r) => String(r.id))
    expect(visibleAssistants).toEqual([aClean.id])

    // W1 classification: u1 excluded, u2 strip_batch, u3 clean; worker_handoffs completely excluded
    expect(classifyArchivedExchangeContamination(db, u1.id)).toBe('exclude')
    expect(classifyArchivedExchangeContamination(db, u2.id)).toBe('strip_batch')
    expect(classifyArchivedExchangeContamination(db, u3.id)).toBe('clean')
    expect(isWorkerHandoffContaminated(db, tWorkerResumed)).toBe(true)

    const batchFlagged = db.prepare(`
      SELECT e.user_message_id, (${batchHasForgottenOrSuppressedMemberSql(db, 'e.user_message_id')}) AS contaminated
      FROM archived_exchanges e
      WHERE e.session_id = ?
      ORDER BY e.user_seq ASC
    `).all(sessionId) as Array<{ user_message_id: string; contaminated: number }>
    expect(batchFlagged).toEqual([
      { user_message_id: u1.id, contaminated: 1 },
      { user_message_id: u2.id, contaminated: 1 },
      { user_message_id: u3.id, contaminated: 0 },
    ])
  })

  it('flags consumed steer root exchanges and worker handoffs as contaminated while ignoring non-consumed steers', () => {
    const now = Date.parse('2026-12-18T12:00:00Z')
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - 86_400_000)

    const rootA = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'user', text: 'Initial task prompt',
      turnId: null, localId: null, attachments: [], createdAtMs: now - 20_000,
    })
    const steerConsumed = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'user', text: 'Steer append with secret Topaz-55',
      turnId: null, localId: null, attachments: [], createdAtMs: now - 19_000,
    })
    const rootB = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'user', text: 'Clean task prompt',
      turnId: null, localId: null, attachments: [], createdAtMs: now - 15_000,
    })
    const steerCancelled = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'user', text: 'Cancelled steer forgotten later',
      turnId: null, localId: null, attachments: [], createdAtMs: now - 14_000,
    })
    recordHumanMemoryMessage(db, rootA.id)
    recordHumanMemoryMessage(db, steerConsumed.id)
    recordHumanMemoryMessage(db, rootB.id)
    recordHumanMemoryMessage(db, steerCancelled.id)

    const tA1 = randomUUID()
    const tA2 = randomUUID()
    const tB1 = randomUUID()
    db.prepare(`
      INSERT INTO turns (id, session_id, user_message_id, parent_turn_id, source, title, execution_status, run_epoch, started_at_ms, ended_at_ms)
      VALUES
        (?, ?, ?, NULL, 'worker', 'a1', 'cancelled', 'epoch-1', ?, ?),
        (?, ?, ?, ?, 'worker', 'a2', 'completed', 'epoch-1', ?, ?),
        (?, ?, ?, NULL, 'worker', 'b1', 'completed', 'epoch-1', ?, ?)
    `).run(
      tA1, sessionId, rootA.id, now - 20_000, now - 19_000,
      tA2, sessionId, rootA.id, tA1, now - 19_000, now - 18_000,
      tB1, sessionId, rootB.id, now - 15_000, now - 14_000,
    )

    db.prepare(`
      INSERT INTO steer_queue (id, target_turn_id, expected_generation, instruction, kind, status, successor_turn_id, created_at_ms, updated_at_ms, source_message_seq, source_message_id)
      VALUES
        (?, ?, 1, 'Steer append with secret Topaz-55', 'append', 'consumed', ?, ?, ?, ?, ?),
        (?, ?, 1, 'Cancelled steer', 'append', 'cancelled', NULL, ?, ?, ?, ?)
    `).run(
      randomUUID(), tA1, tA2, now - 19_000, now - 18_500, steerConsumed.seq, steerConsumed.id,
      randomUUID(), tB1, now - 14_000, now - 13_500, steerCancelled.seq, steerCancelled.id,
    )

    const aReplyA = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'assistant', text: 'Handled Topaz-55',
      turnId: tA2, localId: null, attachments: [], createdAtMs: now - 18_000,
    })
    const aReplyB = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'assistant', text: 'Clean reply B',
      turnId: tB1, localId: null, attachments: [], createdAtMs: now - 14_000,
    })

    db.prepare(`
      INSERT INTO archived_exchanges (user_message_id, session_id, user_seq, settled_seq, settled_order, entry_kind, user_excerpt, attachment_summary, assistant_excerpt, worker_turn_id, report_names, settled_at_ms)
      VALUES
        (?, ?, ?, ?, 1, 'exchange', 'Initial task prompt\nSteer append with secret Topaz-55', '', 'Handled Topaz-55', ?, '[]', ?),
        (?, ?, ?, ?, 2, 'exchange', 'Clean task prompt', '', 'Clean reply B', ?, '[]', ?)
    `).run(
      rootA.id, sessionId, rootA.seq, aReplyA.seq, tA2, now - 18_000,
      rootB.id, sessionId, rootB.seq, aReplyB.seq, tB1, now - 14_000,
    )
    db.prepare(`
      INSERT INTO worker_handoffs (worker_turn_id, session_id, origin_user_message_id, settled_seq, settled_order, status, headline, key_facts, created_at_ms)
      VALUES
        (?, ?, ?, ?, 1, 'completed', 'Task A', 'Topaz-55 done', ?),
        (?, ?, ?, ?, 2, 'completed', 'Task B', 'Clean B done', ?)
    `).run(
      tA2, sessionId, rootA.id, aReplyA.seq, now - 18_000,
      tB1, sessionId, rootB.id, aReplyB.seq, now - 14_000,
    )

    // Forget both steerConsumed and steerCancelled
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'topaz', content: 'Topaz-55', sourceMessageIds: [steerConsumed.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'cancelled_steer', content: 'Cancelled secret', sourceMessageIds: [steerCancelled.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 5_000, redact: (t) => t, author: { kind: 'dream' } })
    for (const key of ['topaz', 'cancelled_steer']) {
      const id = String(db.prepare('SELECT id FROM memory_items WHERE fact_key = ?').get(key)?.id)
      forgetMemoryItem(db, id, now - 4_000)
    }

    const steerFlagged = db.prepare(`
      SELECT e.user_message_id, (${contaminatedSteerRootSql(db, 'e.user_message_id')}) AS contaminated
      FROM archived_exchanges e
      WHERE e.session_id = ?
      ORDER BY e.user_seq ASC
    `).all(sessionId) as Array<{ user_message_id: string; contaminated: number }>
    expect(steerFlagged).toEqual([
      { user_message_id: rootA.id, contaminated: 1 },
      { user_message_id: rootB.id, contaminated: 0 },
    ])

    expect(classifyArchivedExchangeContamination(db, rootA.id)).toBe('exclude')
    expect(classifyArchivedExchangeContamination(db, rootB.id)).toBe('clean')
    expect(isSharedBatchAssistantSuppressed(db, aReplyA.id)).toBe(true)
    expect(isSharedBatchAssistantSuppressed(db, aReplyB.id)).toBe(false)
    expect(isWorkerHandoffContaminated(db, tA2)).toBe(true)
    expect(isWorkerHandoffContaminated(db, tB1)).toBe(false)

    const allowedExchanges = db.prepare(`
      SELECT e.user_message_id FROM archived_exchanges e
      LEFT JOIN messages m ON m.id = e.user_message_id
      WHERE e.session_id = ? ${archivedExchangeExclusionSql(db, 'e', 'm')}
    `).all(sessionId).map((r) => String(r.user_message_id))
    expect(allowedExchanges).toEqual([rootB.id])

    const allowedWorkers = db.prepare(`
      SELECT h.worker_turn_id FROM worker_handoffs h
      WHERE h.session_id = ? ${workerHandoffExclusionSql(db, 'h.origin_user_message_id', 'h.worker_turn_id')}
    `).all(sessionId).map((r) => String(r.worker_turn_id))
    expect(allowedWorkers).toEqual([tB1])
  })

  it('tracks optional clippedHumanMessages on AttemptTelemetryBuffer without breaking defaults', () => {
    const target = createAttemptTelemetryBuffer()
    const source = createAttemptTelemetryBuffer()
    expect(target.clippedHumanMessages).toBe(0)
    recordClippedHumanMessages(source, 2)
    recordClippedHumanMessages(source)
    mergeAttemptTelemetryBuffer(target, source)
    expect(target.clippedHumanMessages).toBe(3)
  })
})
