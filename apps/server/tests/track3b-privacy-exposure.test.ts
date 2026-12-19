import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openDatabase, transaction } from '../src/db/database.ts'
import { recallContext, recallMemorySourceExchanges } from '../src/db/context-recall.ts'
import { forgetMemoryItem, forgetMemoryObservation } from '../src/db/memory-forget.ts'
import {
  bumpMemoryPrivacyRevision,
  memoryRevision,
  nextMemoryRevision,
  recordHumanMemoryMessage,
  workerMemoryPrivacyRevision,
} from '../src/db/memory-items.ts'
import { applyObservationCommitOps } from '../src/db/memory-observations.ts'
import { deliveryExternallyForgotten, hasExternalForget } from '../src/db/memory-privacy.ts'
import { claimReview, finishReview } from '../src/db/memory-review.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readTaskContext } from '../src/db/primary-read.ts'
import { claimTask, completeTask } from '../src/db/primary-tasks.ts'
import { insertRouterDecision } from '../src/db/router-decisions.ts'
import {
  confirmRouterDelivery,
  prepareRouterDelivery,
  readRouterBinding,
  readRouterSession,
  routerStorageResult,
  settleCancelledRouter,
  settleRouterDelivery,
  startRouterDelivery,
} from '../src/db/router-sessions.ts'
import { saveState } from '../src/db/runtime-state.ts'
import {
  claimWorkerBinding,
  recordWorkerMemoryTarget,
  recordWorkerQuiescence,
  resolveWorkerRecallDelivery,
  startWorkerDelivery,
} from '../src/db/session-bindings.ts'
import { insertTimelineMessage } from '../src/db/sessions.ts'
import { createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { claimNextSupervisorJob, commitSupervisorCheckin } from '../src/db/subsession-supervisor.ts'
import { enqueueSupervisorJobInTransaction } from '../src/db/subsession-supervisor-meta.ts'
import { readTurnSteps } from '../src/db/turn-steps.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { AdaptiveModelRouter } from '../src/services/adaptive-model-router.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { dispatchRecall, readRecall } from '../src/services/broker-recall.ts'
import { formatMcpCapabilitySignature } from '../src/services/broker-tools.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { gatewayOptions } from '../src/services/gateway-options.ts'
import { gatewaySessionCache } from '../src/services/gateway-session-cache.ts'
import { createMcpBroker } from '../src/services/mcp-broker.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryRouter } from '../src/services/primary-router.ts'
import { createPrimaryWorker } from '../src/services/primary-worker.ts'
import { createSubsessionSupervisor } from '../src/services/subsession-supervisor.ts'
import { activeTurnStreams } from '../src/services/turn-stream.ts'
import { createRouterChannel } from '../src/services/router-channel.ts'
import { readRouterPromptBody } from '../src/acp/router-profile.ts'
import { createRouterContinuation } from '../src/services/router-continuation.ts'
import { routerToolDeclarations } from '../src/services/router-coord-server.ts'
import { projectRouterInput, routerDigest, routerPrivacy, routerPrivacyReduced } from '../src/services/router-projection.ts'
import { createRouterReadback } from '../src/services/router-readback.ts'
import { createRouterTools } from '../src/services/router-tools.ts'
import { createTurnProgress } from '../src/services/turn-progress.ts'
import { projectTurnV1 } from '@hachimi/protocol'
import { admitWorkerFixture } from './support/worker-admission.ts'

const baseNow = Date.UTC(2026, 11, 18, 12, 0, 0)
const identityRedact = (text: string) => text
const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
})

function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function createVaults(dir: string) {
  const keysPath = join(dir, 'keys.json')
  writeFileSync(
    keysPath,
    JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
    { mode: 0o600 },
  )
  const unlocked = createVaultStore(dir, keysPath)
  const locked = createVaultStore(dir, join(dir, 'missing-keys.json'))
  return { unlocked, locked }
}

function addHumanMessage(db: ReturnType<typeof openDatabase>, sessionId: string, text: string, createdAtMs = baseNow) {
  const msg = insertTimelineMessage(db, {
    id: randomUUID(),
    sessionId,
    role: 'user',
    text,
    turnId: null,
    localId: null,
    attachments: [],
    createdAtMs,
  })
  recordHumanMemoryMessage(db, msg.id)
  return msg
}

function createTestSessionCache(db: ReturnType<typeof openDatabase>, homeDir: string, vault: ReturnType<typeof createVaultStore>) {
  void vault
  return gatewaySessionCache(db, homeDir, {
    ...gatewayOptions({ HACHIMI_DATABASE: join(homeDir, 'db.sqlite'), HACHIMI_AUTH_TOKEN: 'test-token' }),
    dataDir: homeDir,
    launch: {
      executable: process.execPath,
      args: [],
      cwd: homeDir,
      home: homeDir,
      fakeAgy: { scenarioPath: '', gateDir: homeDir, dumpPath: '' },
    },
  })
}

function setupWarmRouter(
  db: ReturnType<typeof openDatabase>,
  sessionId: string,
  epoch: string,
  vault: ReturnType<typeof createVaultStore>,
  nowMs: number,
) {
  const adm = admitPrimaryMessage(db, sessionId, { localId: randomUUID(), text: 'warm router turn' }, {
    now: nowMs, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
  })
  if (adm.result !== 'created') throw new Error('expected router created')
  const task = claimTask(db, sessionId, 'router', epoch, nowMs + 1)!
  insertRouterDecision(db, task, true, nowMs + 1)
  const snapshot = readTaskContext(db, task)
  const previous = readRouterSession(db, sessionId)
  const input = projectRouterInput(db, task, snapshot, previous, nowMs + 1, vault)
  const env = {
    account: 'acct-1',
    credential: 'cred-1',
    backend: 'local',
    cwd: '/tmp',
    digest: routerDigest(['fp', readRouterPromptBody(), routerDigest(routerToolDeclarations)]),
    mcp: routerDigest(routerToolDeclarations),
  }
  const lease = prepareRouterDelivery(db, task, env, input.members, input.target, readRouterBinding(db, sessionId))!
  expect(startRouterDelivery(db, lease, {
    sessionId: 'agy-router-' + randomUUID(),
    providerVersion: '1',
    model: 'gemini-pro',
    thought: null,
    processId: 'proc-r-1',
    processGeneration: 1,
  })).toBe(true)
  expect(confirmRouterDelivery(db, lease, {
    processId: 'proc-r-1',
    processGeneration: 1,
    modelCallMs: 25,
    contextTokens: 300,
  })).toBe(true)
  routerStorageResult(db, lease, 'proc-r-1', 1, true)
  transaction(db, () => settleRouterDelivery(db, task, 'completed'))
  completeTask(db, task, 'completed', nowMs + 2, null, { text: 'ok', attachments: [] })
  const binding = readRouterBinding(db, sessionId)!
  expect(binding.status).toBe('ready')
  return { task, binding }
}

function setupWarmWorker(
  db: ReturnType<typeof openDatabase>,
  primaryId: string,
  epoch: string,
  nowMs: number,
  committedMemoryRevision?: number,
) {
  const created = transaction(db, () => createTaskThreadInTransaction(db, primaryId, {
    localId: randomUUID(), text: 'warm worker turn',
  }, { now: nowMs, runEpoch: epoch, maxPromptBytes }, { key: randomUUID() }))
  if (created.result !== 'created') throw new Error('expected thread created')
  const task = claimTask(db, primaryId, 'worker', epoch, nowMs + 1)!
  const env = {
    account: 'acct-1',
    credential: 'cred-1',
    backend: 'local' as const,
    cwd: '/tmp',
    project: null,
    reportScope: randomUUID(),
    profile: 'scoped' as const,
    mcp: formatMcpCapabilitySignature({ v: 2, connectors: {}, serverNames: {} }),
    digest: 'digest-1',
  }
  const { lease } = claimWorkerBinding(db, task, 1, env, { inputDigest: task.id, accept: () => undefined })!
  const privacy = workerMemoryPrivacyRevision(db)
  recordWorkerMemoryTarget(db, lease, committedMemoryRevision ?? task.memoryRevision, privacy, 0, true)
  expect(startWorkerDelivery(db, lease, {
    sessionId: 'agy-worker-' + randomUUID(),
    providerVersion: '1',
    model: 'gemini-pro',
    thought: null,
  })).toBe(true)
  expect(recordWorkerQuiescence(db, lease, {
    processId: 'proc-w-1',
    processGeneration: 1,
    modelCallMs: nowMs + 2,
    contextTokens: 400,
  })).toBe(true)
  completeTask(db, task, 'completed', nowMs + 3, null, { text: 'done', attachments: [] })
  return { threadId: created.taskThread.sessionId, lease, task }
}

describe('Track 3b Wave 0A — Privacy-Clock & Exposure Accounting', () => {
  it('GPT P0-1: prevents clock collision after async sweep on two-forget sequence and catches provisional observation forgets across UI & Reviewer paths', async () => {
    const dir = tempDir('hch-p0-1-')
    const { unlocked } = createVaults(dir)
    using db = openDatabase(':memory:')
    const epoch = randomUUID()
    const primary = initializePrimary(db, baseNow - 10_000)
    const msgA = addHumanMessage(db, primary, 'Fact A secret note', baseNow - 9000)
    const msgB = addHumanMessage(db, primary, 'Fact B visible note', baseNow - 8000)

    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'preference', factKey: 'fact_a', content: 'Prefers Fact A', sourceMessageIds: [msgA.id] },
      { op: 'add', bucket: 'user', category: 'preference', factKey: 'fact_b', content: 'Prefers Fact B', sourceMessageIds: [msgB.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 7000, redact: identityRedact, author: { kind: 'router' } })

    const itemA = db.prepare("SELECT id FROM memory_items WHERE fact_key = 'fact_a'").get() as { id: string }
    const itemB = db.prepare("SELECT id FROM memory_items WHERE fact_key = 'fact_b'").get() as { id: string }

    // 1. Forget A -> advances both memoryRevision and workerMemoryPrivacyRevision to R
    forgetMemoryItem(db, itemA.id, baseNow - 6000)
    const revAfterForgetA = memoryRevision(db)
    expect(workerMemoryPrivacyRevision(db)).toBe(revAfterForgetA)

    // 2. Async sweep bumps privacy clock without advancing memory_revision (R + 1)
    const cache = await createTestSessionCache(db, dir, unlocked)
    cache.identity = async () => ({ account: 'acct-1', credential: 'cred-1', reusable: true })
    createRouterContinuation(db, {
      cache,
      platform: { cwd: '/tmp', backend: 'local', fingerprint: 'fp', available: () => true, hasResident: () => true },
      vault: unlocked,
      now: () => baseNow,
    })
    const sweepPriv = bumpMemoryPrivacyRevision(db)
    saveState(db, 'chat_forget_sweep_privacy_revision', String(sweepPriv))
    expect(sweepPriv).toBe(revAfterForgetA + 1)
    expect(memoryRevision(db)).toBe(revAfterForgetA)
    cache.contextChanged()

    // 3. Warm Router and warm Worker admitted at (mem=R, priv=R+1) seeing Fact B
    const warmRouter = setupWarmRouter(db, primary, epoch, unlocked, baseNow - 5000)
    const warmWorker = setupWarmWorker(db, primary, epoch, baseNow - 4000)

    // 4. Forget B -> MUST allocate rev R+2 > sweepPriv (R+1) and retire BOTH warm sessions!
    expect(nextMemoryRevision(db)).toBe(sweepPriv + 1)
    forgetMemoryItem(db, itemB.id, baseNow - 3000)
    expect(memoryRevision(db)).toBe(sweepPriv + 1)
    expect(workerMemoryPrivacyRevision(db)).toBe(sweepPriv + 1)

    cache.contextChanged()
    expect(readRouterBinding(db, primary)).toBeUndefined()
    expect(db.prepare('SELECT status, invalidation_reason FROM session_bindings WHERE home_scope = ?').get(warmRouter.binding.homeScope))
      .toEqual({ status: 'invalid', invalidation_reason: 'router_privacy_changed' })
    expect(db.prepare('SELECT status, invalidation_reason FROM session_bindings WHERE home_scope = ?').get(warmWorker.lease.homeScope))
      .toEqual({ status: 'invalid', invalidation_reason: 'memory_forgotten' })

    // 5. Provisional observation forget via UI (forgetMemoryObservation) inserts min_created_revision = NULL and retires warm sessions
    const msgObsUi = addHumanMessage(db, primary, 'Observation UI note', baseNow - 2000)
    const msgObsRev = addHumanMessage(db, primary, 'Observation Reviewer note', baseNow - 1900)
    const beforeObsRev = workerMemoryPrivacyRevision(db)
    transaction(db, () => {
      applyObservationCommitOps(db, {
        ops: [
          {
            op: 'propose',
            opId: 'obs-ui',
            origin: 'review',
            kind: 'preference',
            bucket: 'user',
            draftFact: 'UI provisional coffee note',
            scopeNote: null,
            sourceMessageIds: [msgObsUi.id],
            rawSourceMessageIds: [msgObsUi.id],
          },
          {
            op: 'propose',
            opId: 'obs-rev',
            origin: 'review',
            kind: 'preference',
            bucket: 'user',
            draftFact: 'Reviewer provisional tea note',
            scopeNote: null,
            sourceMessageIds: [msgObsRev.id],
            rawSourceMessageIds: [msgObsRev.id],
          },
        ],
        dispositions: [],
        visibleObservationIds: new Set(),
        snapshotForgetRevision: beforeObsRev,
        sameBatchForgottenMessageIds: new Set(),
        sameBatchForgetDigests: new Set(),
        now: baseNow - 1800,
        redact: identityRedact,
      })
    })
    const obsRows = db.prepare("SELECT id, draft_fact FROM memory_observations WHERE status = 'provisional'").all() as Array<{ id: string; draft_fact: string }>
    const uiObsId = obsRows.find((r) => r.draft_fact.includes('UI'))!.id
    const revObsId = obsRows.find((r) => r.draft_fact.includes('Reviewer'))!.id

    // Sweep again + admit fresh warm Router & Worker before UI provisional forget
    const sweepPriv2 = bumpMemoryPrivacyRevision(db)
    saveState(db, 'chat_forget_sweep_privacy_revision', String(sweepPriv2))
    cache.contextChanged()
    const warmRouterUi = setupWarmRouter(db, primary, epoch, unlocked, baseNow - 1500)
    const warmWorkerUi = setupWarmWorker(db, primary, epoch, baseNow - 1400)

    forgetMemoryObservation(db, uiObsId, baseNow - 1000)
    const uiForgetEvent = db.prepare("SELECT revision, min_created_revision FROM memory_events WHERE op = 'forget' ORDER BY id DESC LIMIT 1")
      .get() as { revision: number; min_created_revision: number | null }
    expect(uiForgetEvent.min_created_revision).toBeNull()
    expect(uiForgetEvent.revision).toBe(sweepPriv2 + 1)

    cache.contextChanged()
    expect(db.prepare('SELECT status FROM session_bindings WHERE home_scope = ?').get(warmRouterUi.binding.homeScope))
      .toEqual({ status: 'invalid' })
    expect(db.prepare('SELECT status FROM session_bindings WHERE home_scope = ?').get(warmWorkerUi.lease.homeScope))
      .toEqual({ status: 'invalid' })

    // Reviewer forget path on provisional observation
    const warmRouterRev = setupWarmRouter(db, primary, epoch, unlocked, baseNow - 900)
    const warmWorkerRev = setupWarmWorker(db, primary, epoch, baseNow - 800)
    const reviewJob = claimReview(db, primary, baseNow - 700, 'consolidate')!
    expect(reviewJob).toBeDefined()
    const reviewRes = finishReview(db, reviewJob, [], baseNow - 600, identityRedact, undefined, {
      forgetObservationIds: [revObsId],
    })
    expect(reviewRes).toBe(1)
    const revForgetEvent = db.prepare("SELECT revision, min_created_revision FROM memory_events WHERE op = 'forget' ORDER BY id DESC LIMIT 1")
      .get() as { revision: number; min_created_revision: number | null }
    expect(revForgetEvent.min_created_revision).toBeNull()

    cache.contextChanged()
    expect(db.prepare('SELECT status FROM session_bindings WHERE home_scope = ?').get(warmRouterRev.binding.homeScope))
      .toEqual({ status: 'invalid' })
    expect(db.prepare('SELECT status FROM session_bindings WHERE home_scope = ?').get(warmWorkerRev.lease.homeScope))
      .toEqual({ status: 'invalid' })
  })

  it('GPT P0-2: tracks exposedMemoryRevisions on Router events, rejects stale event output on post-watcher-release forget, and aborts prepared events on mid-render forget', async () => {
    const dir = tempDir('hch-p0-2-')
    const { unlocked } = createVaults(dir)
    using db = openDatabase(':memory:')
    const epoch = randomUUID()
    const primary = initializePrimary(db, baseNow - 10_000)

    // 1. Seed warm Router at rev R
    const warm = setupWarmRouter(db, primary, epoch, unlocked, baseNow - 9000)
    const baseRev = readRouterSession(db, primary).memory

    // 2. Add Fact C at R + 1 without running a foreground turn (router_sessions.memory_revision stays R)
    const msgC = addHumanMessage(db, primary, 'Fact C added before event', baseNow - 8000)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'fact_c', content: 'Project Fact C detail', sourceMessageIds: [msgC.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 7000, redact: identityRedact, author: { kind: 'reviewer' } })
    const itemC = db.prepare("SELECT id FROM memory_items WHERE fact_key = 'fact_c'").get() as { id: string }
    const revC = memoryRevision(db)
    expect(revC).toBeGreaterThan(baseRev)

    // Create a thread + supervisor job to own the Router event
    const createdThread = transaction(db, () => createTaskThreadInTransaction(db, primary, {
      localId: randomUUID(), text: 'background task',
    }, { now: baseNow - 6000, runEpoch: epoch, maxPromptBytes }, { key: randomUUID() }))
    if (createdThread.result !== 'created') throw new Error('expected thread')
    const wTurn = claimTask(db, primary, 'worker', epoch, baseNow - 5900)!
    completeTask(db, wTurn, 'completed', baseNow - 5800, null, { text: 'worker done', attachments: [] })
    transaction(db, () => enqueueSupervisorJobInTransaction(db, {
      sourceTurnId: wTurn.id,
      threadSessionId: createdThread.taskThread.sessionId,
      sourceStatus: 'completed',
      sourceReason: null,
      now: baseNow - 5700,
    }))
    const job = claimNextSupervisorJob(db, primary, baseNow - 5600)!
    const eventOwner = {
      kind: 'event' as const,
      routerId: primary,
      ownerTurnId: job.sourceTurnId,
      generation: wTurn.generation,
      epoch,
      originMessageId: wTurn.userMessageId,
      originSeq: 1,
      jobTurnIds: [wTurn.id],
    }

    // 3. Test A: Event completes cleanly, exposes revC via exposedMemoryRevisions while router_sessions.memory stays baseRev,
    //    then Fact C is forgotten -> warm Router MUST be retired!
    const cache = await createTestSessionCache(db, dir, unlocked)
    cache.identity = async () => ({ account: 'acct-1', credential: 'cred-1', reusable: true })
    const routerPlatform = {
      cwd: '/tmp',
      backend: 'local' as const,
      fingerprint: 'fp',
      available: () => true,
      hasResident: () => true,
    }
    const continueSession = createRouterContinuation(db, {
      cache,
      platform: routerPlatform,
      vault: unlocked,
      now: () => baseNow,
    })
    let capturedToolRevision: number | undefined
    const channel = createRouterChannel(db, async ({ continuation, text, tool }) => {
      continuation!.activated?.('proc-e-1', 1)
      continuation!.beforePrompt({
        sessionId: warm.binding.sessionId!,
        providerVersion: '1',
        model: 'gemini-pro',
        thought: null,
        processId: 'proc-e-1',
        processGeneration: 1,
      })
      const factRes = await tool({
        name: 'recall_context',
        callId: randomUUID(),
        input: { pointer: { kind: 'memory', category: 'ongoing_fact', factKey: 'fact_c' }, cursor: 0 },
      }) as { text?: string }
      if (factRes.text?.includes('Project Fact C detail')) capturedToolRevision = revC
      continuation!.captured({
        outcome: 'completed',
        capture: 'read',
        expectedCalls: 1,
        basis: 'inclusive',
        calls: [{ callKey: 'c1', rowid: 1, evidence: 'acp', model: 'gemini-pro', inputTotal: 50, inputMiss: 0, cacheRead: 50, output: 10, pairStatus: 'known' }],
        acp: { input: 50, output: 10, read: 0, readConflict: false },
      })
      continuation!.settled(true, true)
      text('Event report referencing Fact C')
      return 'completed'
    }, {
      vault: unlocked,
      continueSession,
    })

    const status1 = await channel.executeEvent({
      owner: eventOwner,
      watermarkSeq: wTurn.inputWatermarkSeq,
      memoryRevision: baseRev, // Intentionally stale outer rev — continueEvent MUST bind tools to revC!
      maxSettledOrder: 0,
      envelopeText: 'Check job',
      eventScope: {
        allowedThreadIds: new Set([createdThread.taskThread.sessionId]),
        onAutoReply: () => ({ ok: false, error: 'unused' }),
      },
      outer: new AbortController().signal,
      disconnected: () => {},
      text: () => {},
    })
    expect(status1).toBe('completed')
    expect(capturedToolRevision).toBe(revC)
    transaction(db, () => settleRouterDelivery(db, eventOwner, 'completed'))
    expect(readRouterSession(db, primary).memory).toBe(baseRev) // Watermark stays R!
    const eventDelivery = db.prepare("SELECT target_json, state FROM session_deliveries WHERE turn_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(eventOwner.ownerTurnId) as { target_json: string; state: string }
    expect(eventDelivery.state).toBe('committed')
    expect(JSON.parse(eventDelivery.target_json).exposedMemoryRevisions).toEqual([baseRev, revC])

    // Forget Fact C -> exposedMemoryRevisions catches it and retires warm Router!
    forgetMemoryItem(db, itemC.id, baseNow - 5000)
    expect(hasExternalForget(db, warm.binding.version, warm.binding.homeScope, baseRev)).toBe(true)
    const { projection, memory } = readRouterSession(db, primary)
    expect(routerPrivacyReduced(db, warm.binding.homeScope, memory, projection!, routerPrivacy(db, unlocked, baseNow))).toBe(true)
    cache.contextChanged()
    expect(readRouterBinding(db, primary)).toBeUndefined()

    // 4. Test B: Race AFTER watcher release and BEFORE event settlement tx (GPT P0-2)!
    const msgD = addHumanMessage(db, primary, 'Fact D secret event fact', baseNow - 4000)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'fact_d', content: 'Project Fact D secret', sourceMessageIds: [msgD.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 3900, redact: identityRedact, author: { kind: 'reviewer' } })
    const itemD = db.prepare("SELECT id FROM memory_items WHERE fact_key = 'fact_d'").get() as { id: string }

    // Warm Router again at current rev (includes Fact D)
    setupWarmRouter(db, primary, epoch, unlocked, baseNow - 3500)
    const createdThread2 = transaction(db, () => createTaskThreadInTransaction(db, primary, {
      localId: randomUUID(), text: 'background task 2',
    }, { now: baseNow - 3400, runEpoch: epoch, maxPromptBytes }, { key: randomUUID() }))
    if (createdThread2.result !== 'created') throw new Error('expected thread 2')
    const wTurn2 = claimTask(db, primary, 'worker', epoch, baseNow - 3300)!
    completeTask(db, wTurn2, 'completed', baseNow - 3200, null, { text: 'worker 2 done', attachments: [] })
    transaction(db, () => enqueueSupervisorJobInTransaction(db, {
      sourceTurnId: wTurn2.id,
      threadSessionId: createdThread2.taskThread.sessionId,
      sourceStatus: 'completed',
      sourceReason: null,
      now: baseNow - 3100,
    }))
    const job2 = claimNextSupervisorJob(db, primary, baseNow - 3000)!
    const eventOwner2 = {
      kind: 'event' as const,
      routerId: primary,
      ownerTurnId: job2.sourceTurnId,
      generation: wTurn2.generation,
      epoch,
      originMessageId: wTurn2.userMessageId,
      originSeq: 1,
      jobTurnIds: [wTurn2.id],
    }

    // Intercept right after continueSession.event returns (watcher already released!) and forget Fact D BEFORE primary-router settlement tx
    const wrappedContinue = Object.assign(
      (...args: Parameters<typeof continueSession>) => continueSession(...args),
      {
        async event(args: Parameters<NonNullable<typeof continueSession.event>>[0]) {
          const res = await continueSession.event!(args)
          forgetMemoryItem(db, itemD.id, baseNow - 2500)
          return res
        },
      },
    )
    const primaryRouter = createPrimaryRouter(db, async ({ continuation, text }) => {
      continuation!.activated?.('proc-e-2', 1)
      continuation!.beforePrompt({
        sessionId: readRouterBinding(db, primary)!.sessionId!,
        providerVersion: '1',
        model: 'gemini-pro',
        thought: null,
        processId: 'proc-e-2',
        processGeneration: 1,
      })
      continuation!.captured({
        outcome: 'completed',
        capture: 'read',
        expectedCalls: 1,
        basis: 'inclusive',
        calls: [{ callKey: 'c2', rowid: 1, evidence: 'acp', model: 'gemini-pro', inputTotal: 50, inputMiss: 0, cacheRead: 50, output: 10, pairStatus: 'known' }],
        acp: { input: 50, output: 10, read: 0, readConflict: false },
      })
      continuation!.settled(true, true)
      text('Leaked Fact D summary')
      return 'completed'
    }, {
      vault: unlocked,
      continueSession: wrappedContinue,
      events: createGatewayEvents(),
      timeline: () => {},
      publish: () => {},
      settled: () => {},
      steering: { finish() {}, apply() {} } as never,
      workerEnabled: true,
    })
    const eventResult = await primaryRouter.executeSubsessionEvent({
      owner: eventOwner2,
      envelopeText: 'Check job 2',
      eventScope: {
        allowedThreadIds: new Set([createdThread2.taskThread.sessionId]),
        onAutoReply: () => ({ ok: false, error: 'unused' }),
      },
      signal: new AbortController().signal,
    })
    expect(eventResult).toEqual({ status: 'interrupted_unknown', text: '', retryable: false })
    expect(readRouterBinding(db, primary)).toBeUndefined()
    const staleBinding = db.prepare("SELECT status, invalidation_reason FROM session_bindings WHERE router_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(primary) as { status: string; invalidation_reason: string }
    expect(staleBinding).toEqual({ status: 'invalid', invalidation_reason: 'router_privacy_changed' })

    // 5. Test C: Warm Router event delivery aborted during 'prepared' (before startRouterDelivery) if Fact E exposed ahead is forgotten mid-flight
    setupWarmRouter(db, primary, epoch, unlocked, baseNow - 2400)
    const msgE = addHumanMessage(db, primary, 'Fact E prepared fence', baseNow - 2300)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'fact_e', content: 'Project Fact E detail', sourceMessageIds: [msgE.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 2200, redact: identityRedact, author: { kind: 'reviewer' } })
    const itemE = db.prepare("SELECT id FROM memory_items WHERE fact_key = 'fact_e'").get() as { id: string }

    const createdThread3 = transaction(db, () => createTaskThreadInTransaction(db, primary, {
      localId: randomUUID(), text: 'background task 3',
    }, { now: baseNow - 2100, runEpoch: epoch, maxPromptBytes }, { key: randomUUID() }))
    if (createdThread3.result !== 'created') throw new Error('expected thread 3')
    const wTurn3 = claimTask(db, primary, 'worker', epoch, baseNow - 2050)!
    completeTask(db, wTurn3, 'completed', baseNow - 2000, null, { text: 'worker 3 done', attachments: [] })
    transaction(db, () => enqueueSupervisorJobInTransaction(db, {
      sourceTurnId: wTurn3.id,
      threadSessionId: createdThread3.taskThread.sessionId,
      sourceStatus: 'completed',
      sourceReason: null,
      now: baseNow - 1950,
    }))
    const job3 = claimNextSupervisorJob(db, primary, baseNow - 1900)!
    const eventOwner3 = {
      kind: 'event' as const,
      routerId: primary,
      ownerTurnId: job3.sourceTurnId,
      generation: wTurn3.generation,
      epoch,
      originMessageId: wTurn3.userMessageId,
      originSeq: 1,
      jobTurnIds: [wTurn3.id],
    }
    let promptCalledOnPreparedAbort = false
    const preparedChannel = createRouterChannel(db, async ({ signal }) => {
      // Delivery is still 'prepared' (beforePrompt NOT called yet) -> forget Fact E + notify cache -> signal MUST abort!
      forgetMemoryItem(db, itemE.id, baseNow - 1800)
      cache.contextChanged()
      if (signal.aborted) return 'cancelled'
      promptCalledOnPreparedAbort = true
      return 'completed'
    }, {
      vault: unlocked,
      continueSession,
    })
    const statusPrepared = await preparedChannel.executeEvent({
      owner: eventOwner3,
      watermarkSeq: wTurn3.inputWatermarkSeq,
      memoryRevision: memoryRevision(db),
      maxSettledOrder: 0,
      envelopeText: 'Check job 3',
      eventScope: {
        allowedThreadIds: new Set([createdThread3.taskThread.sessionId]),
        onAutoReply: () => ({ ok: false, error: 'unused' }),
      },
      outer: new AbortController().signal,
      disconnected: () => {},
      text: () => {},
    })
    expect(statusPrepared).toBe('cancelled')
    expect(promptCalledOnPreparedAbort).toBe(false)
    expect(db.prepare('SELECT state FROM session_deliveries WHERE turn_id = ? ORDER BY rowid DESC LIMIT 1').get(eventOwner3.ownerTurnId))
      .toEqual({ state: 'abandoned' })
  })

  it('Opus Decision 6: keeps cancelled Router turn warm across archive-only revision, reuses it when clean, and retires it if forgotten', async () => {
    const dir = tempDir('hch-dec6-')
    const { unlocked } = createVaults(dir)
    using db = openDatabase(':memory:')
    const epoch = randomUUID()
    const primary = initializePrimary(db, baseNow - 10_000)

    // 1. Seed warm Router at rev R
    const warm = setupWarmRouter(db, primary, epoch, unlocked, baseNow - 9000)
    const revR = readRouterSession(db, primary).memory

    // 2. Add a fact at rev R+1 and run Turn 2 at R+1 with matching projection (simulate archive-only rev R+1 with empty core digest diff)
    const msgArch = addHumanMessage(db, primary, 'Archival fact at R+1', baseNow - 8000)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'arch_fact', content: 'Archive-only detail', sourceMessageIds: [msgArch.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 7000, redact: identityRedact, author: { kind: 'reviewer' } })
    const itemArch = db.prepare("SELECT id FROM memory_items WHERE fact_key = 'arch_fact'").get() as { id: string }
    const revR1 = memoryRevision(db)

    // Admit Turn 2 and preserve core projection digests matching previous so CanKeepCancelled passes even though target.memory = R+1 > R
    const adm2 = admitPrimaryMessage(db, primary, { localId: randomUUID(), text: 'cancelled turn' }, {
      now: baseNow - 6000, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    if (adm2.result !== 'created') throw new Error('expected router turn 2')
    const turn2 = claimTask(db, primary, 'router', epoch, baseNow - 5900)!
    insertRouterDecision(db, turn2, true, baseNow - 5900)
    const snap2 = readTaskContext(db, turn2)
    const prev2 = readRouterSession(db, primary)
    const input2 = projectRouterInput(db, turn2, snap2, prev2, baseNow - 5900, unlocked)
    // Simulate archive-only projection where core memory digest matches prev2.projection.memory
    const target2 = {
      ...input2.target,
      projection: { ...input2.target.projection, memory: prev2.projection!.memory },
    }
    const lease2 = prepareRouterDelivery(db, turn2, {
      account: 'acct-1',
      credential: 'cred-1',
      backend: 'local',
      cwd: '/tmp',
      digest: 'd',
      mcp: 'm',
    }, input2.members, target2, readRouterBinding(db, primary))!
    expect(startRouterDelivery(db, lease2, {
      sessionId: warm.binding.sessionId!,
      providerVersion: '1',
      model: 'gemini-pro',
      thought: null,
      processId: 'proc-r-2',
      processGeneration: 2,
    })).toBe(true)

    // Cancel Turn 2 -> NoSpuriousDiscard keeps warm Router ready with cancelled_notice = 1 and state = 'cancelled'
    settleCancelledRouter(db, turn2, {
      source: 'user_cancel',
      lease: lease2,
      processId: 'proc-r-2',
      processGeneration: 2,
      live: () => true,
      discard: async () => {},
    }, true)
    const keptBinding = readRouterBinding(db, primary)!
    expect(keptBinding).toMatchObject({ homeScope: warm.binding.homeScope, status: 'ready', cancelledNotice: true })
    expect(db.prepare('SELECT state FROM session_deliveries WHERE id = ?').get(lease2.deliveryId)).toEqual({ state: 'cancelled' })

    // 3a. Without external forget, Turn 3 can reuse the kept warm Router
    const cache = await createTestSessionCache(db, dir, unlocked)
    cache.registerRouterPrivacy((sessionId) => {
      const s = readRouterSession(db, sessionId)
      const b = readRouterBinding(db, sessionId)
      const cur = routerPrivacy(db, unlocked, baseNow)
      if (b && s.projection && routerPrivacyReduced(db, b.homeScope, s.memory, s.projection, cur)) {
        db.prepare("UPDATE session_bindings SET status='invalid',invalidation_reason='router_privacy_changed',version=version+1 WHERE home_scope=?").run(b.homeScope)
      }
    })
    cache.contextChanged()
    expect(readRouterBinding(db, primary)?.homeScope).toBe(warm.binding.homeScope)
    expect(readRouterSession(db, primary).memory).toBe(revR)

    // 3b. External forget of rev R+1 fact MUST detect the 'cancelled' delivery exposure and retire the kept warm Router!
    forgetMemoryItem(db, itemArch.id, baseNow - 4000)
    expect(revR1).toBeGreaterThan(revR)
    cache.contextChanged()
    expect(readRouterBinding(db, primary)).toBeUndefined()
    expect(db.prepare('SELECT status, invalidation_reason FROM session_bindings WHERE home_scope = ?').get(warm.binding.homeScope))
      .toEqual({ status: 'invalid', invalidation_reason: 'router_privacy_changed' })
  })

  it('GPT P0-3 + Opus P1-4: resolves Worker recall at max(task.memoryRevision, committed), fails closed on stale fence/owner, and denies unrecorded stateless recall', async () => {
    const dir = tempDir('hch-p0-3-')
    const { unlocked } = createVaults(dir)
    using db = openDatabase(':memory:')
    const epoch = randomUUID()
    const primary = initializePrimary(db, baseNow - 10_000)

    const seedExchange = (text: string, reply: string, atMs: number) => {
      const adm = admitPrimaryMessage(db, primary, { localId: randomUUID(), text }, {
        now: atMs, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
      })
      if (adm.result !== 'created') throw new Error('expected exchange')
      const rt = claimTask(db, primary, 'router', epoch, atMs + 1)!
      completeTask(db, rt, 'completed', atMs + 2, null, { text: reply, attachments: [] })
      return adm.message
    }

    const msgX = seedExchange('Exchange X historical', 'Reply X historical', baseNow - 9000)
    const msgY = seedExchange('Exchange Y current', 'Reply Y current', baseNow - 8000)

    // Rev R: Fact X added
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'fact_x_key', content: 'TokenXOnlyAtR', sourceMessageIds: [msgX.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 7000, redact: identityRedact, author: { kind: 'reviewer' } })
    const revR = memoryRevision(db)
    const itemX = db.prepare("SELECT id FROM memory_items WHERE fact_key = 'fact_x_key'").get() as { id: string }

    // Admit Worker task whose frozen task.memoryRevision = revR
    const admW = admitWorkerFixture(db, primary, { localId: randomUUID(), text: 'Worker P1-4' }, {
      now: baseNow - 6000, runEpoch: epoch, deterministic: true, desktop: false, maxPromptBytes,
    })
    if (admW.result !== 'created') throw new Error('expected worker')
    const taskR = claimTask(db, primary, 'worker', epoch, baseNow - 5900)!
    expect(taskR.memoryRevision).toBe(revR)

    // Rev R+1: retire Fact X; Rev R+2: add Fact Y
    commitMemoryEdits(db, [
      { op: 'retire', bucket: 'memory', targets: [itemX.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 5000, redact: identityRedact, author: { kind: 'reviewer' } })
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'fact_y_key', content: 'TokenYOnlyAtR2', sourceMessageIds: [msgY.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 4000, redact: identityRedact, author: { kind: 'reviewer' } })
    const revR2 = memoryRevision(db)
    expect(revR2).toBeGreaterThan(revR)

    // Simulate a warm Worker binding whose committed revision is revR2 resuming taskR (task.memoryRevision = revR)
    const env = {
      account: 'acct-1',
      credential: 'cred-1',
      backend: 'local' as const,
      cwd: '/tmp',
      project: null,
      reportScope: randomUUID(),
      profile: 'scoped' as const,
      mcp: formatMcpCapabilitySignature({ v: 2, connectors: {}, serverNames: {} }),
      digest: 'digest-p14',
    }
    const { lease: firstLease } = claimWorkerBinding(db, taskR, 1, env, { inputDigest: 'd1', accept: () => undefined })!
    recordWorkerMemoryTarget(db, firstLease, revR2, workerMemoryPrivacyRevision(db), 0, true)
    startWorkerDelivery(db, firstLease, { sessionId: 'agy-w-p14', providerVersion: '1', model: 'gemini-pro', thought: null })
    recordWorkerQuiescence(db, firstLease, { processId: 'pw-1', processGeneration: 1, modelCallMs: baseNow - 3500, contextTokens: 100 })
    // Release first turn cleanly so binding becomes 'ready' with committed = revR2
    db.prepare("UPDATE session_deliveries SET state='committed' WHERE id=?").run(firstLease.deliveryId)
    db.prepare("UPDATE session_bindings SET status='ready', owner_turn_id=NULL, owner_generation=NULL, owner_epoch=NULL, version=version+1 WHERE home_scope=?").run(firstLease.homeScope)
    // Mark taskR completed and create a second worker turn in the same chain whose task.memoryRevision is older revR
    completeTask(db, taskR, 'completed', baseNow - 3400, null, { text: 'done 1', attachments: [] })
    const admW2 = transaction(db, () => createTaskThreadInTransaction(db, primary, { localId: randomUUID(), text: 'turn 2' }, {
      now: baseNow - 3300, runEpoch: epoch, maxPromptBytes,
    }, { key: randomUUID() }))
    if (admW2.result !== 'created') throw new Error('expected thread 2')
    const task2 = claimTask(db, primary, 'worker', epoch, baseNow - 3200)!
    // Force task2.memoryRevision back to revR (simulating queued task admitted before committed revR2)
    db.prepare('UPDATE turns SET memory_revision = ? WHERE id = ?').run(revR, task2.id)
    const staleRevTask2 = { ...task2, memoryRevision: revR }
    // Attach task2 to firstLease's chain and claim it
    db.prepare('UPDATE task_chain_turns SET chain_id = ? WHERE turn_id = ?').run(firstLease.chainId, task2.id)
    const { lease: lease2 } = claimWorkerBinding(db, staleRevTask2, 1, env, { inputDigest: 'd2', accept: () => undefined })!
    recordWorkerMemoryTarget(db, lease2, revR2, workerMemoryPrivacyRevision(db), 0, false)
    startWorkerDelivery(db, lease2, { sessionId: 'agy-w-p14', providerVersion: '1', model: 'gemini-pro', thought: null })

    // 1. Live cached Worker recall MUST use recorded delivery exposure revR2 (NOT older revR!)
    expect(resolveWorkerRecallDelivery(db, staleRevTask2, 'cached')).toEqual({ status: 'live', memoryRevision: revR2 })
    const boundary = { sessionId: primary, watermarkSeq: 100, maxSettledOrder: 100, memoryRevision: revR }
    const resY = dispatchRecall(db, unlocked, boundary, {
      jsonrpc: '2.0',
      method: 'tools/call',
      id: 1,
      params: { name: 'recall_context', arguments: { query: 'TokenYOnlyAtR2' } },
    }, undefined, 'UTC', undefined, staleRevTask2, 'cached') as { content: Array<{ text: string }> }
    expect(JSON.parse(resY.content[0]!.text).entries).toHaveLength(1)

    const resX = dispatchRecall(db, unlocked, boundary, {
      jsonrpc: '2.0',
      method: 'tools/call',
      id: 2,
      params: { name: 'recall_context', arguments: { query: 'TokenXOnlyAtR' } },
    }, undefined, 'UTC', undefined, staleRevTask2, 'cached') as { content: Array<{ text: string }> }
    expect(JSON.parse(resX.content[0]!.text).entries).toEqual([])

    // 2. Draining binding fails closed
    db.prepare("UPDATE session_bindings SET status='draining' WHERE home_scope=?").run(lease2.homeScope)
    expect(resolveWorkerRecallDelivery(db, staleRevTask2, 'cached')).toEqual({ status: 'denied' })
    expect(() => dispatchRecall(db, unlocked, boundary, {
      jsonrpc: '2.0',
      method: 'tools/call',
      id: 3,
      params: { name: 'recall_context', arguments: { query: 'TokenYOnlyAtR2' } },
    }, undefined, 'UTC', undefined, staleRevTask2, 'cached')).toThrow('broker_recall_denied')

    // 3. Released binding (version incremented, owner cleared) MUST fail closed — NEVER fall back to stateless!
    db.prepare("UPDATE session_bindings SET status='ready', version=version+1, owner_turn_id=NULL, owner_generation=NULL, owner_epoch=NULL WHERE home_scope=?")
      .run(lease2.homeScope)
    expect(resolveWorkerRecallDelivery(db, staleRevTask2, 'cached')).toEqual({ status: 'denied' })
    expect(resolveWorkerRecallDelivery(db, staleRevTask2, 'stateless')).toEqual({ status: 'denied' })

    // 4. Genuine stateless Worker without recorded exposure in stateless_router_prompts MUST fail closed;
    //    when mounted via mountRecall (stateless), succeeds and respects external forget!
    const admStateless = admitWorkerFixture(db, primary, { localId: randomUUID(), text: 'Stateless worker' }, {
      now: baseNow - 2000, runEpoch: epoch, deterministic: true, desktop: false, maxPromptBytes,
    })
    if (admStateless.result !== 'created') throw new Error('expected stateless worker')
    const statelessTask = claimTask(db, primary, 'worker', epoch, baseNow - 1900)!
    expect(resolveWorkerRecallDelivery(db, statelessTask, 'stateless')).toEqual({ status: 'denied' })
    expect(() => dispatchRecall(db, unlocked, boundary, {
      jsonrpc: '2.0',
      method: 'tools/call',
      id: 4,
      params: { name: 'recall_context', arguments: { query: 'TokenYOnlyAtR2' } },
    }, undefined, 'UTC', undefined, statelessTask, 'stateless')).toThrow('broker_recall_denied')

    const events = createGatewayEvents()
    const shutdown = new AbortController()
    const permissions = createPermissionCoordinator(db, epoch, events, async () => undefined, shutdown.signal, 60_000, () => {})
    const broker = await createMcpBroker({ db, runEpoch: epoch, events, permissions, vault: unlocked })
    try {
      const progress = createTurnProgress(projectTurnV1(statelessTask), events)
      const mounted = broker.mountRecall(statelessTask, progress, shutdown.signal, 0)!
      expect(mounted).toBeDefined()
      try {
        expect(resolveWorkerRecallDelivery(db, statelessTask, 'stateless')).toEqual({
          status: 'stateless',
          memoryRevision: statelessTask.memoryRevision,
        })
        const auth = mounted.server.headers[0]!.value
        const call = async (query: string) => {
          const resp = await fetch(mounted.server.url, {
            method: 'POST',
            headers: { authorization: auth, 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'recall_context', arguments: { query } } }),
          })
          return resp
        }
        await fetch(mounted.server.url, {
          method: 'POST',
          headers: { authorization: auth, 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25' } }),
        })
        await fetch(mounted.server.url, {
          method: 'POST',
          headers: { authorization: auth, 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        })
        const okResp = await call('TokenYOnlyAtR2')
        expect(okResp.status).toBe(200)

        // Forget Fact Y -> deliveryExternallyForgotten trips -> stateless MCP call fails closed!
        const itemY = db.prepare("SELECT id FROM memory_items WHERE fact_key = 'fact_y_key'").get() as { id: string }
        forgetMemoryItem(db, itemY.id, baseNow - 1000)
        expect(deliveryExternallyForgotten(db, statelessTask)).toBe(true)
        const deniedResp = await call('TokenYOnlyAtR2')
        expect(deniedResp.status).toBe(403)
      } finally {
        progress.stop()
        await mounted.revoke()
      }
    } finally {
      shutdown.abort()
      permissions.close()
      await broker.close()
    }
  })

  it('GPT P0-4: enforces vault readiness & pre-pagination redaction on memory readback, strips oversized/secret keys, and blocks secret-only memory->exchange bridging', async () => {
    const dir = tempDir('hch-p0-4-')
    const { unlocked, locked } = createVaults(dir)
    const vaultSecret = 'sk_live_vault_secret_' + randomUUID().replaceAll('-', '')
    const extraCred = 'gw_extra_cred_' + randomUUID().replaceAll('-', '')
    unlocked.write(
      { recordId: 'cred-1', kind: 'broker_credential', bindingHash: 'b'.repeat(64) },
      Buffer.from(vaultSecret, 'utf8'),
      baseNow,
    )

    using db = openDatabase(':memory:')
    const epoch = randomUUID()
    const primary = initializePrimary(db, baseNow - 10_000)

    const admEx = admitPrimaryMessage(db, primary, { localId: randomUUID(), text: 'Configured production cluster' }, {
      now: baseNow - 9000, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    if (admEx.result !== 'created') throw new Error('expected exchange')
    const rtEx = claimTask(db, primary, 'router', epoch, baseNow - 8900)!
    completeTask(db, rtEx, 'completed', baseNow - 8800, null, { text: 'Cluster ready without raw token', attachments: [] })

    const longBody = 'Public prefix ' + '细节说明'.repeat(85) + ` secret=${vaultSecret} cred=${extraCred} tail`
    const oversizedKey = 'oversized_key_' + 'k'.repeat(180)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'cluster_secret', content: longBody, sourceMessageIds: [admEx.message.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: `secret_key_${vaultSecret}`, content: 'Hidden under secret key', sourceMessageIds: [admEx.message.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: oversizedKey, content: 'Oversized key content', sourceMessageIds: [admEx.message.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 7000, redact: identityRedact, author: { kind: 'reviewer' } })

    const admRt = admitPrimaryMessage(db, primary, { localId: randomUUID(), text: 'Check cluster' }, {
      now: baseNow - 6000, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    if (admRt.result !== 'created') throw new Error('expected router')
    const routerTurn = claimTask(db, primary, 'router', epoch, baseNow - 5900)!
    const snap = readTaskContext(db, routerTurn)

    // 1. Missing/locked vault and invalid memoryRevision fail closed BEFORE pagination
    const noVaultTools = createRouterTools(db, routerTurn, {
      maxSettledOrder: snap.maxSettledOrder, signal: new AbortController().signal, opening: () => '', onMutation() {},
    })
    expect(await noVaultTools.tool({
      name: 'recall_context',
      callId: randomUUID(),
      input: { pointer: { kind: 'memory', category: 'ongoing_fact', factKey: 'cluster_secret' }, cursor: 0 },
    })).toEqual({ error: '来源不在本轮授权范围内或已变更' })

    const lockedVaultTools = createRouterTools(db, routerTurn, {
      maxSettledOrder: snap.maxSettledOrder, vault: locked, signal: new AbortController().signal, opening: () => '', onMutation() {},
    })
    expect(await lockedVaultTools.tool({
      name: 'recall_context',
      callId: randomUUID(),
      input: { category: 'ongoing_fact', factKey: 'cluster_secret' },
    })).toEqual({ error: '来源不在本轮授权范围内或已变更' })

    const badRevReadback = createRouterReadback(db, {
      sessionId: primary, watermarkSeq: routerTurn.inputWatermarkSeq, maxSettledOrder: snap.maxSettledOrder, memoryRevision: -1,
    }, () => true, undefined, routerTurn.id, undefined, { vault: unlocked, credentials: [extraCred] })
    expect(await badRevReadback.read({
      pointer: { kind: 'memory', category: 'ongoing_fact', factKey: 'cluster_secret' },
      cursor: 0,
    })).toEqual({ error: '来源不在本轮授权范围内或已变更' })

    // 2. Ready vault redacts item.content BEFORE pagination across cursor 0 and cursor > 0, and rejects secret factKey / strips oversized pointer
    const readyTools = createRouterTools(db, routerTurn, {
      maxSettledOrder: snap.maxSettledOrder,
      vault: unlocked,
      credentials: [extraCred],
      signal: new AbortController().signal,
      opening: () => '',
      onMutation() {},
    })
    let cursor: number | null = 0
    let combined = ''
    let pages = 0
    while (cursor !== null) {
      const page = await readyTools.tool({
        name: 'recall_context',
        callId: randomUUID(),
        input: { pointer: { kind: 'memory', category: 'ongoing_fact', factKey: 'cluster_secret' }, cursor },
      }) as { dataOnly?: boolean; text?: string; nextCursor?: number | null }
      expect(page.dataOnly).toBe(true)
      expect(page.text).not.toContain(vaultSecret)
      expect(page.text).not.toContain(extraCred)
      combined += page.text ?? ''
      cursor = page.nextCursor ?? null
      pages++
    }
    expect(pages).toBeGreaterThanOrEqual(2)
    expect(combined).toContain('[已隐藏]')

    // Secret-bearing factKey fails closed
    expect(await readyTools.tool({
      name: 'recall_context',
      callId: randomUUID(),
      input: { category: 'ongoing_fact', factKey: `secret_key_${vaultSecret}` },
    })).toEqual({ error: '来源不在本轮授权范围内或已变更' })

    // Oversized factKey (> 160 chars) does NOT emit an unresolvable pointer
    const oversizedRes = await readyTools.tool({
      name: 'recall_context',
      callId: randomUUID(),
      input: { category: 'ongoing_fact', factKey: oversizedKey },
    }) as { dataOnly?: boolean; text?: string; pointer?: unknown }
    expect(oversizedRes.dataOnly).toBe(true)
    expect(oversizedRes.text).toContain('Oversized key content')
    expect(oversizedRes.pointer).toBeUndefined()

    // 3. Secret-only query CANNOT match memory_items.content or fact_key to reveal linked exchange across Router OR Worker!
    const boundary = {
      sessionId: primary,
      watermarkSeq: routerTurn.inputWatermarkSeq,
      maxSettledOrder: snap.maxSettledOrder,
      memoryRevision: routerTurn.memoryRevision,
    }
    for (const secretQuery of [vaultSecret, extraCred]) {
      const routerRes = readRecall(db, unlocked, boundary, { query: secretQuery }, true, 'UTC', undefined, [extraCred]) as { entries: string[] }
      expect(routerRes.entries).toEqual([])
      const workerRpc = dispatchRecall(db, unlocked, boundary, {
        jsonrpc: '2.0',
        method: 'tools/call',
        id: 1,
        params: { name: 'recall_context', arguments: { query: secretQuery } },
      }, undefined, 'UTC', [extraCred]) as { content: Array<{ text: string }> }
      expect(JSON.parse(workerRpc.content[0]!.text).entries).toEqual([])
    }

    // Non-secret query on the same item STILL bridges cleanly to the linked exchange with secrets redacted
    const safeBridge = readRecall(db, unlocked, boundary, { query: 'Public prefix' }, true, 'UTC', undefined, [extraCred]) as { entries: string[] }
    expect(safeBridge.entries).toHaveLength(1)
    expect(safeBridge.entries[0]).toContain('Configured production cluster')
    expect(safeBridge.entries[0]).not.toContain(vaultSecret)
    expect(safeBridge.entries[0]).not.toContain(extraCred)
  })

  it('P0-4 regression: redacted-only ranking prevents secret-only displacement at limit=1 and removes raw BM25 ordering bias', () => {
    using db = openDatabase(':memory:')
    const epoch = randomUUID()
    const primary = initializePrimary(db, baseNow - 200_000)
    const secretTok = 'sk_bm25_secret_only_' + randomUUID().replaceAll('-', '')
    const redact = (text: string) => text.replaceAll(secretTok, '[已隐藏]')

    const addExchange = (userText: string, replyText: string, atMs: number) => {
      const adm = admitPrimaryMessage(db, primary, { localId: randomUUID(), text: userText }, {
        now: atMs, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
      })
      if (adm.result !== 'created') throw new Error('expected exchange')
      const rt = claimTask(db, primary, 'router', epoch, atMs + 2000)!
      completeTask(db, rt, 'completed', atMs + 2500, null, { text: replyText, attachments: [] })
      return adm.message
    }

    // (a) Hidden secret-matching row MUST NOT displace a visible match when limit = 1
    const olderVisibleMsg = addExchange('VisibleOrbitMarker fallback exchange', 'Visible reply', baseNow - 120_000)
    const newerSecretMsg = addExchange('Unrelated header only', 'Unrelated reply only', baseNow - 100_000)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'vis_key', content: 'VisibleOrbitMarker', sourceMessageIds: [olderVisibleMsg.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'sec_key', content: `${secretTok} ${secretTok}`, sourceMessageIds: [newerSecretMsg.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 90_000, redact: identityRedact, author: { kind: 'reviewer' } })

    const admBoundary = admitPrimaryMessage(db, primary, { localId: randomUUID(), text: 'probe' }, {
      now: baseNow - 80_000, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    if (admBoundary.result !== 'created') throw new Error('expected boundary msg')
    const probeTurn = claimTask(db, primary, 'router', epoch, baseNow - 78_000)!
    const snap = readTaskContext(db, probeTurn)
    const boundary = {
      sessionId: primary,
      watermarkSeq: probeTurn.inputWatermarkSeq,
      maxSettledOrder: snap.maxSettledOrder,
      memoryRevision: probeTurn.memoryRevision,
    }
    const bridgeLimit1 = recallMemorySourceExchanges(db, boundary, {
      tokens: [secretTok, 'VisibleOrbitMarker'],
      limit: 1,
    }, redact)
    expect(bridgeLimit1).toHaveLength(1)
    expect(bridgeLimit1[0]!.id).toBe(olderVisibleMsg.id)

    // (b) Hidden raw BM25 density MUST NOT reorder two visible redacted hits
    // Row A has huge raw BM25 density on hidden secretTok (10 occurrences) and only 1 visible occurrence of 'AtlasMetric';
    // Row B has 2 visible occurrences of 'AtlasMetric' and 0 secret tokens. Redacted scoring MUST rank Row B first!
    completeTask(db, probeTurn, 'completed', baseNow - 75_000, null, { text: 'probe ok', attachments: [] })
    const msgRowB = addExchange('AtlasMetric summary', 'AtlasMetric confirmed twice', baseNow - 60_000)
    const msgRowA = addExchange('AtlasMetric ' + `${secretTok} `.repeat(12), 'Single visible hit with secret noise', baseNow - 40_000)
    const admProbe2 = admitPrimaryMessage(db, primary, { localId: randomUUID(), text: 'probe 2' }, {
      now: baseNow - 20_000, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    if (admProbe2.result !== 'created') throw new Error('expected probe 2')
    const probeTurn2 = claimTask(db, primary, 'router', epoch, baseNow - 18_000)!
    const snap2 = readTaskContext(db, probeTurn2)
    const results = recallContext(db, {
      sessionId: primary,
      watermarkSeq: probeTurn2.inputWatermarkSeq,
      maxSettledOrder: snap2.maxSettledOrder,
      memoryRevision: probeTurn2.memoryRevision,
    }, { query: `AtlasMetric ${secretTok}` }, redact)
    expect(results.map((r) => r.id)).toEqual([msgRowB.id, msgRowA.id])

    // (c) Hidden-secret raw FTS hit MUST NOT suppress a visible memory-bridge match on the same exchange
    completeTask(db, probeTurn2, 'completed', baseNow - 17_000, null, { text: 'probe 2 ok', attachments: [] })
    const msgHiddenFtsBridge = addExchange(`Check ${secretTok} details`, 'Stored safely', baseNow - 15_000)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'bridge_only', content: 'BridgeOnlyTopic marker', sourceMessageIds: [msgHiddenFtsBridge.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 14_000, redact: identityRedact, author: { kind: 'reviewer' } })
    const admProbe3 = admitPrimaryMessage(db, primary, { localId: randomUUID(), text: 'probe 3' }, {
      now: baseNow - 12_000, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    if (admProbe3.result !== 'created') throw new Error('expected probe 3')
    const probeTurn3 = claimTask(db, primary, 'router', epoch, baseNow - 10_000)!
    const snap3 = readTaskContext(db, probeTurn3)
    const bridgeUnmasked = recallContext(db, {
      sessionId: primary,
      watermarkSeq: probeTurn3.inputWatermarkSeq,
      maxSettledOrder: snap3.maxSettledOrder,
      memoryRevision: probeTurn3.memoryRevision,
    }, { query: `${secretTok} BridgeOnlyTopic` }, redact)
    expect(bridgeUnmasked.map((r) => r.id)).toEqual([msgHiddenFtsBridge.id])
  })

  it('P0-2 regression: draining/invalid bindings revalidate privacy in settleRouterDelivery, primary-router rejects non-committed cached events, and commitSupervisorCheckin aborts on forgotten event delivery', async () => {
    const dir = tempDir('hch-p0-2-checkin-')
    const { unlocked } = createVaults(dir)
    using db = openDatabase(':memory:')
    const epoch = randomUUID()
    const primary = initializePrimary(db, baseNow - 10_000)

    const warm = setupWarmRouter(db, primary, epoch, unlocked, baseNow - 9000)
    const msgF = addHumanMessage(db, primary, 'Fact F for draining & checkin', baseNow - 8000)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'fact_f', content: 'Project Fact F secret', sourceMessageIds: [msgF.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 7000, redact: identityRedact, author: { kind: 'reviewer' } })
    const itemF = db.prepare("SELECT id FROM memory_items WHERE fact_key = 'fact_f'").get() as { id: string }

    const createdThread = transaction(db, () => createTaskThreadInTransaction(db, primary, {
      localId: randomUUID(), text: 'subtask draining',
    }, { now: baseNow - 6000, runEpoch: epoch, maxPromptBytes }, { key: randomUUID() }))
    if (createdThread.result !== 'created') throw new Error('expected thread')
    const wTurn = claimTask(db, primary, 'worker', epoch, baseNow - 5900)!
    completeTask(db, wTurn, 'completed', baseNow - 5800, null, { text: 'done', attachments: [] })
    transaction(db, () => enqueueSupervisorJobInTransaction(db, {
      sourceTurnId: wTurn.id,
      threadSessionId: createdThread.taskThread.sessionId,
      sourceStatus: 'completed',
      sourceReason: null,
      now: baseNow - 5700,
    }))
    const job = claimNextSupervisorJob(db, primary, baseNow - 5600)!
    const eventOwner = {
      kind: 'event' as const,
      routerId: primary,
      ownerTurnId: job.sourceTurnId,
      generation: wTurn.generation,
      epoch,
      originMessageId: wTurn.userMessageId,
      originSeq: 1,
      jobTurnIds: [wTurn.id],
    }

    const cache = await createTestSessionCache(db, dir, unlocked)
    cache.identity = async () => ({ account: 'acct-1', credential: 'cred-1', reusable: true })
    const continueSession = createRouterContinuation(db, {
      cache,
      platform: { cwd: '/tmp', backend: 'local', fingerprint: 'fp', available: () => true, hasResident: () => true },
      vault: unlocked,
      now: () => baseNow,
    })

    // (a) Binding becomes 'draining' with non-privacy reason ('router_storage_unconfirmed') + external forget occurs
    //     before settleRouterDelivery -> settleRouterDelivery MUST return { settled: true, committed: false, stale: true, reason: 'router_privacy_changed' }
    //     and primary-router MUST reject output!
    const wrappedContinue = Object.assign(
      (...args: Parameters<typeof continueSession>) => continueSession(...args),
      {
        async event(args: Parameters<NonNullable<typeof continueSession.event>>[0]) {
          const res = await continueSession.event!(args)
          db.prepare("UPDATE session_bindings SET status = 'draining', invalidation_reason = 'router_storage_unconfirmed' WHERE home_scope = ?")
            .run(warm.binding.homeScope)
          forgetMemoryItem(db, itemF.id, baseNow - 5000)
          return res
        },
      },
    )
    const primaryRouter = createPrimaryRouter(db, async ({ continuation, text }) => {
      continuation!.activated?.('proc-drain', 1)
      continuation!.beforePrompt({
        sessionId: warm.binding.sessionId!,
        providerVersion: '1',
        model: 'gemini-pro',
        thought: null,
        processId: 'proc-drain',
        processGeneration: 1,
      })
      continuation!.captured({
        outcome: 'completed',
        capture: 'read',
        expectedCalls: 1,
        basis: 'inclusive',
        calls: [{ callKey: 'cdrain', rowid: 1, evidence: 'acp', model: 'gemini-pro', inputTotal: 40, inputMiss: 0, cacheRead: 40, output: 10, pairStatus: 'known' }],
        acp: { input: 40, output: 10, read: 0, readConflict: false },
      })
      continuation!.settled(true, true)
      text('Should be rejected when draining')
      return 'completed'
    }, {
      vault: unlocked,
      continueSession: wrappedContinue,
      events: createGatewayEvents(),
      timeline: () => {},
      publish: () => {},
      settled: () => {},
      steering: { finish() {}, apply() {} } as never,
      workerEnabled: true,
    })

    const drainRes = await primaryRouter.executeSubsessionEvent({
      owner: eventOwner,
      envelopeText: 'Check draining race',
      eventScope: {
        allowedThreadIds: new Set([createdThread.taskThread.sessionId]),
        onAutoReply: () => ({ ok: false, error: 'unused' }),
      },
      signal: new AbortController().signal,
    })
    expect(drainRes).toEqual({ status: 'interrupted_unknown', text: '', retryable: false })
    const bindingAfterDrain = db.prepare("SELECT status, invalidation_reason FROM session_bindings WHERE home_scope = ?")
      .get(warm.binding.homeScope) as { status: string; invalidation_reason: string }
    expect(bindingAfterDrain).toEqual({ status: 'invalid', invalidation_reason: 'router_privacy_changed' })

    // (b) Check-in publication transaction MUST abort and suppress check-in when triggering Router delivery was externally forgotten!
    const checkinRes = commitSupervisorCheckin(db, {
      sourceTurnId: job.sourceTurnId,
      primarySessionId: primary,
      threadSessionId: createdThread.taskThread.sessionId,
      category: 'milestone',
      summary: 'Should not publish',
      plainText: 'Should not publish body',
      now: baseNow - 4000,
    })
    expect(checkinRes).toEqual({ suppressed: true })
    expect(db.prepare('SELECT 1 FROM task_thread_checkins WHERE source_turn_id = ?').get(job.sourceTurnId)).toBeUndefined()
    expect(db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE source_turn_id = ?').get(job.sourceTurnId))
      .toEqual({ status: 'suppressed' })

    // (c) Stateless supervisor event check-in (without cached delivery record) MUST also fence inside commitSupervisorCheckin
    const msgF2 = addHumanMessage(db, primary, 'Stateless checkin fact', baseNow - 3900)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'stateless_checkin_fact', content: 'Stateless checkin value', sourceMessageIds: [msgF2.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 3800, redact: identityRedact, author: { kind: 'reviewer' } })
    const itemF2 = db.prepare("SELECT id FROM memory_items WHERE fact_key = 'stateless_checkin_fact'").get() as { id: string }

    const thread2 = transaction(db, () => createTaskThreadInTransaction(db, primary, {
      localId: randomUUID(), text: 'subtask stateless checkin',
    }, { now: baseNow - 3700, runEpoch: epoch, maxPromptBytes }, { key: randomUUID() }))
    if (thread2.result !== 'created') throw new Error('expected thread2')
    const wTurn2 = claimTask(db, primary, 'worker', epoch, baseNow - 3600)!
    completeTask(db, wTurn2, 'completed', baseNow - 3500, null, { text: 'done 2', attachments: [] })
    transaction(db, () => enqueueSupervisorJobInTransaction(db, {
      sourceTurnId: wTurn2.id,
      threadSessionId: thread2.taskThread.sessionId,
      sourceStatus: 'completed',
      sourceReason: null,
      now: baseNow - 3400,
    }))
    const emittedMessages: unknown[] = []
    const supShutdown = new AbortController()
    const supervisor = createSubsessionSupervisor({
      db,
      sessionId: primary,
      epoch,
      events: createGatewayEvents(),
      shutdown: supShutdown.signal,
      vault: unlocked,
      executeRouterEvent: async () => {
        forgetMemoryItem(db, itemF2.id, baseNow - 3300)
        return { status: 'completed', text: 'Should be suppressed by stateless check-in privacy fence' }
      },
      onAdmittedAutoReply: () => {},
      onPrimaryMessage: (msg) => { emittedMessages.push(msg) },
      onThreadPublished: () => {},
    })
    try {
      supervisor.wake()
      await vi.waitFor(() => {
        const row = db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE source_turn_id = ?')
          .get(wTurn2.id) as { status: string } | undefined
        expect(row?.status).toBe('suppressed')
      }, { timeout: 2000 })
      expect(emittedMessages).toEqual([])
      expect(db.prepare('SELECT 1 FROM task_thread_checkins WHERE source_turn_id = ?').get(wTurn2.id)).toBeUndefined()
    } finally {
      supShutdown.abort()
      await supervisor.close()
    }
  })

  it('P0 stateless worker fencing: aborts execution and discards streamed/previewed output when external forget occurs after prompt prep', async () => {
    const dir = tempDir('hch-p0-stateless-fence-')
    const { unlocked } = createVaults(dir)
    using db = openDatabase(':memory:')
    const epoch = randomUUID()
    const primary = initializePrimary(db, baseNow - 10_000)

    const msgS = addHumanMessage(db, primary, 'Stateless secret fact', baseNow - 9000)
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'preference', factKey: 'stateless_secret', content: 'Stateless secret token', sourceMessageIds: [msgS.id] },
    ], { snapshotRevision: memoryRevision(db), now: baseNow - 8000, redact: identityRedact, author: { kind: 'reviewer' } })
    const itemS = db.prepare("SELECT id FROM memory_items WHERE fact_key = 'stateless_secret'").get() as { id: string }

    // Create a stateless thread worker (sessionCache omitted -> stateless mode)
    const createdThread = transaction(db, () => createTaskThreadInTransaction(db, primary, {
      localId: randomUUID(), text: 'Run stateless worker task',
    }, { now: baseNow - 7000, runEpoch: epoch, maxPromptBytes }, { key: randomUUID() }))
    if (createdThread.result !== 'created') throw new Error('expected thread')
    const task = claimTask(db, primary, 'worker', epoch, baseNow - 6900)!

    const events = createGatewayEvents()
    const previews: string[] = []
    const stepEvents: string[] = []
    events.subscribe((frame) => {
      if (frame.version === 2 && frame.type === 'turn.step') stepEvents.push(frame.step.text)
    }, 'active', () => true, 2)
    const origReplyPreview = events.replyPreview.bind(events)
    events.replyPreview = (t, text, mode) => {
      previews.push(text)
      origReplyPreview(t, text, mode)
    }

    const shutdown = new AbortController()
    const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), shutdown.signal, 60_000, () => {})
    const attachments = createAttachmentStore(db, dir)
    let observedAborted = false
    let immediateLiveSnap: ReturnType<typeof activeTurnStreams> | undefined
    const worker = createPrimaryWorker({
      db,
      workspace: dir,
      attachments,
      events,
      permissions,
      vault: unlocked,
      desktopAutomationEnabled: false,
      fake: false,
      modelRouter: new AdaptiveModelRouter(db),
      executor: {
        async execute(turn) {
          // Verify beforePrompt succeeds before forget, then emit partial text and trigger external forget!
          expect(turn.beforePrompt?.()).toBe(true)
          await turn.onUpdate({ type: 'agent_message_chunk', text: 'First safe chunk ', sessionId: task.sessionId })
          forgetMemoryItem(db, itemS.id, baseNow - 6000)
          // Immediately check live snapshot BEFORE timer fires: MUST return blank & discard steps
          immediateLiveSnap = activeTurnStreams(db, task.sessionId)
          expect(turn.beforePrompt?.()).toBe(false)
          await vi.waitFor(() => {
            expect(turn.signal.aborted).toBe(true)
          }, { timeout: 1000 })
          observedAborted = turn.signal.aborted
          await turn.onUpdate({ type: 'agent_message_chunk', text: 'Leaked stale chunk', sessionId: task.sessionId })
          return 'completed'
        },
        async close() {},
      },
    })

    const outcome = await worker.execute(task, shutdown.signal, { drained: true })
    expect(immediateLiveSnap).toEqual([{
      turnId: task.id,
      userMessageId: task.userMessageId,
      generation: task.generation,
      steps: [],
      activeSeq: 0,
      truncatedCount: 0,
      activeText: '',
    }])
    expect(observedAborted).toBe(true)
    expect(outcome.status).toBe('interrupted_unknown')
    expect(outcome.reply).toBeUndefined()
    expect(readTurnSteps(db, task.id).steps).toEqual([])
    expect(stepEvents).toEqual([])
    // 'Leaked stale chunk' MUST NEVER reach preview or turn_steps!
    expect(previews.join('')).not.toContain('Leaked stale chunk')
  })
})
