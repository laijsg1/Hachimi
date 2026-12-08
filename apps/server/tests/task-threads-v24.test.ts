import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { modelCapabilitiesResponseSchema, taskThreadSchema } from '@hachimi/protocol'
import { expect, it, vi } from 'vitest'
import { openDatabase, transaction } from '../src/db/database.ts'
import { migrate } from '../src/db/migrations.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { importLegacyMemory, readMemory } from '../src/db/memory-items.ts'
import { saveModelCapability } from '../src/db/model-capabilities.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readTaskContext } from '../src/db/primary-read.ts'
import { claimTask, completeTask, findTask, insertTask, readTurnInput } from '../src/db/primary-tasks.ts'
import { commitRouterMutation, readRouterDecision } from '../src/db/router-decisions.ts'
import { saveState } from '../src/db/runtime-state.ts'
import { claimWorkerBinding, coldWorkerCapsule, committedWorkerMemoryRevision, recordWorkerQuiescence, startWorkerDelivery, workerCapsule } from '../src/db/session-bindings.ts'
import { createSession, insertTimelineMessage } from '../src/db/sessions.ts'
import { beginCancellation, recordOperation, settleCancellation } from '../src/db/steering.ts'
import { cancelTaskInTransaction } from '../src/db/task-cancellation.ts'
import {
  admitTaskThreadCompact, admitTaskThreadMessage, createTaskThreadInTransaction,
  existingTaskThreadFromSource, startTaskThreadInTransaction,
} from '../src/db/task-thread-admission.ts'
import {
  dismissTaskThreadInTransaction, findTaskThread, listTaskThreads, patchTaskThreadConfig,
  readValidTaskThreadCompaction, resolveThreadModelConfig,
} from '../src/db/task-threads.ts'
import { initializePrimary, readSessionConfig, saveSessionConfig } from '../src/db/workbench-state.ts'
import { createRestHandler } from '../src/http/rest.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { AdaptiveModelRouter } from '../src/services/adaptive-model-router.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { formatMcpCapabilitySignature } from '../src/services/broker-tools.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { gatewayOptions } from '../src/services/gateway-options.ts'
import { gatewaySessionCache } from '../src/services/gateway-session-cache.ts'
import { createMcpBroker } from '../src/services/mcp-broker.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryWorker } from '../src/services/primary-worker.ts'
import { createTaskThreadOrchestrator } from '../src/services/task-thread-orchestrator.ts'
import { createWorkbench } from '../src/services/workbench.ts'
import { createWorkerModelRouting } from '../src/services/worker-model-routing.ts'
import { workerPrompt } from '../src/services/worker-prompt.ts'
import { checkLatestReopen } from './support/schema.ts'

const now = 1_700_000_000_000

it('migrates v23 data with task_chains, session_bindings, messages, turns, permissions and all 5 triggers to v24', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hachimi-v24-migration-'))
  const dbPath = join(dir, 'hachimi.sqlite')
  try {
    const seeded = (() => {
      using db = openDatabase(dbPath, 23)
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 23 })
      const primary = initializePrimary(db, now)
      const epoch = randomUUID()
      const created = transaction(db, () => createTaskThreadInTransaction(db, primary, {
        localId: 'legacy-thread', title: 'Legacy thread', text: 'Initial task',
      }, { now, runEpoch: epoch, maxPromptBytes }, { key: 'client:legacy-thread' }))
      if (created.result !== 'created') throw new Error('expected created')
      const threadId = created.taskThread.sessionId
      const task = claimTask(db, primary, 'worker', epoch, now + 1)!
      const env = {
        account: 'acc-1', credential: 'cred-1', backend: 'local', cwd: '/tmp', project: null,
        reportScope: task.id, profile: 'scoped',
        mcp: formatMcpCapabilitySignature({ v: 2, connectors: {}, serverNames: {} }), digest: 'digest',
      }
      const claimed = claimWorkerBinding(db, task, 1, env, { inputDigest: 'd'.repeat(64), accept: () => undefined })!
      startWorkerDelivery(db, claimed.lease, { sessionId: 'acp-1', model: 'm1', thought: 'low', providerVersion: '1.0' })
      recordWorkerQuiescence(db, claimed.lease, { processId: 'p1', processGeneration: 1, modelCallMs: now + 2, contextTokens: 200 })
      completeTask(db, task, 'completed', now + 3, null, { text: 'Done', attachments: [] })
      db.prepare(`
        INSERT INTO permission_requests (id, session_id, turn_id, tool_call_id, action, target_summary, options, status, created_at_ms, expires_at_ms, run_epoch)
        VALUES (?, ?, ?, 'tc-1', 'run', 'cmd', '[]', 'pending', ?, ?, ?)
      `).run(randomUUID(), threadId, task.id, now + 4, now + 60_000, epoch)
      return { primary, threadId, taskId: task.id, anchorId: created.anchor.id, chainId: claimed.lease.chainId }
    })()

    checkLatestReopen(dbPath, (db) => {
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name LIKE 'task_threads_%' ORDER BY name").all())
        .toEqual([
          { name: 'task_threads_anchor_owner' },
          { name: 'task_threads_message' },
          { name: 'task_threads_permission_insert' },
          { name: 'task_threads_permission_update' },
          { name: 'task_threads_turn' },
        ])
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name IN ('sc_thread_owner','task_threads_recent','task_threads_owner') ORDER BY name").all())
        .toEqual([
          { name: 'sc_thread_owner' },
          { name: 'task_threads_owner' },
          { name: 'task_threads_recent' },
        ])
      const row = db.prepare('SELECT launch_state, initial_turn_id, routing_mode, pinned_model, pinned_thought_level, version FROM task_threads WHERE session_id = ?')
        .get(seeded.threadId)
      expect(row).toMatchObject({
        launch_state: 'started',
        initial_turn_id: seeded.taskId,
        routing_mode: 'auto',
        pinned_model: null,
        pinned_thought_level: null,
      })
      expect(db.prepare('SELECT operation_kind FROM turn_inputs WHERE turn_id = ?').get(seeded.taskId))
        .toEqual({ operation_kind: 'message' })
      expect(db.prepare('SELECT id FROM task_chains WHERE thread_session_id = ?').get(seeded.threadId))
        .toEqual({ id: seeded.chainId })
    })

    using db = openDatabase(dbPath)
    // Verify constraints and triggers actually fire after rebuild
    const versionBefore = Number(db.prepare('SELECT version FROM task_threads WHERE session_id = ?').get(seeded.threadId)?.version)
    insertTimelineMessage(db, {
      id: randomUUID(), sessionId: seeded.threadId, turnId: null, localId: 'trig',
      role: 'user', text: 'Trigger check', createdAtMs: now + 100, attachments: [],
    })
    const versionAfterMsg = Number(db.prepare('SELECT version FROM task_threads WHERE session_id = ?').get(seeded.threadId)?.version)
    expect(versionAfterMsg).toBe(versionBefore + 1)

    expect(() => db.prepare("UPDATE task_threads SET launch_state = 'pending' WHERE session_id = ?").run(seeded.threadId)).toThrow(/CHECK/u)
    expect(() => db.prepare("UPDATE task_threads SET routing_mode = 'pinned' WHERE session_id = ?").run(seeded.threadId)).toThrow(/CHECK/u)
    expect(() => db.prepare("UPDATE task_threads SET pinned_model = 'm1' WHERE session_id = ?").run(seeded.threadId)).toThrow(/CHECK/u)
    expect(() => db.prepare("INSERT INTO task_thread_compactions VALUES (?, 'sum', 1, 0, ?)").run(randomUUID(), now)).toThrow(/FOREIGN KEY/u)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('preserves explicit v23 target when migrating from v22', () => {
  using db = openDatabase(':memory:', 22)
  transaction(db, () => migrate(db, 23))
  expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 23 })
})

it('serves model capabilities, validates per-thread config, and freezes thread routing across creation, start, follow-up, and steer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-thread-config-'))
  try {
    using db = openDatabase(join(dir, 'db.sqlite'))
    const primary = initializePrimary(db, now)
    const epoch = randomUUID()
    const events = createGatewayEvents()
    const published: unknown[] = []
    events.subscribe((frame) => published.push(frame), 'active', () => true, 2, true)
    const shutdown = new AbortController()
    const attachments = createAttachmentStore(db, dir)
    saveSessionConfig(db, {
      routingMode: 'auto', model: null, thoughtLevel: null, providerVersion: '1.0',
      modelConfig: {
        configId: 'model', currentValue: 'model-a',
        options: [{ value: 'model-a', name: 'Model A' }, { value: 'model-b', name: 'Model B' }],
      },
      thoughtLevelConfig: {
        configId: 'effort', currentValue: 'medium',
        options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
      },
    })
    saveModelCapability(db, '1.0', {
      modelId: 'model-a',
      thoughtOptions: {
        configId: 'effort', currentValue: 'medium',
        options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
      },
    })
    saveModelCapability(db, '1.0', { modelId: 'model-b', thoughtOptions: null })

    const admittedTurns: string[] = []
    const taskThreads = createTaskThreadOrchestrator({
      db, sessionId: primary, epoch, events, shutdown: shutdown.signal,
      attachmentsEnabled: true, workerEnabled: true, desktopEnabled: false,
      projectDirectory: (cwd) => ({ cwd, branchLabel: 'main' }),
      timeline() {},
      admitted({ turn }) { admittedTurns.push(turn.id) },
      stop() { throw new Error('unexpected stop') },
    })
    const workbench = createWorkbench({
      db, sessionId: primary, epoch, attachments, attachmentsEnabled: true,
      desktopEnabled: false, desktopAutomationEnabled: false,
      vaultStatus: () => 'unconfigured', events,
      primary: {
        workerSlots: 2, routerEnabled: false, config: () => readSessionConfig(db),
        post() { throw new Error('unused') }, stop() { throw new Error('unused') },
      } as unknown as Parameters<typeof createWorkbench>[0]['primary'],
    })

    // Test HTTP endpoints via createRestHandler
    const handler = createRestHandler({
      auth: { authenticate: () => ({ id: 'owner', kind: 'token', role: 'owner' }) },
      authorizeVaultOps: () => false,
      interactiveEnabled: true,
      taskThreads,
      workbench,
    } as unknown as Parameters<typeof createRestHandler>[0])

    async function call(method: string, path: string, body?: unknown) {
      const { PassThrough } = await import('node:stream')
      const req = new PassThrough() as unknown as import('node:http').IncomingMessage
      req.method = method
      req.url = path
      req.headers = {
        authorization: 'Bearer token',
        ...(body !== undefined && { 'content-type': 'application/json' }),
      }
      const chunks: Buffer[] = []
      let statusCode = 0
      const res = {
        destroyed: false,
        setHeader() {},
        writeHead(code: number) { statusCode = code },
        end(chunk?: unknown) { if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); resolveDone() },
      } as unknown as import('node:http').ServerResponse
      let resolveDone!: () => void
      const done = new Promise<void>((r) => { resolveDone = r })
      handler(req, res)
      if (body !== undefined) (req as unknown as import('node:stream').PassThrough).end(JSON.stringify(body))
      else (req as unknown as import('node:stream').PassThrough).end()
      await done
      return { status: statusCode, json: chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined }
    }

    const caps = await call('GET', '/api/v2/model-capabilities')
    expect(caps.status).toBe(200)
    expect(modelCapabilitiesResponseSchema.parse(caps.json)).toEqual({
      providerVersion: '1.0',
      models: {
        'model-a': { thoughtOptions: { configId: 'effort', currentValue: 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] } },
        'model-b': { thoughtOptions: null },
      },
    })

    // 1. Manual creation with pinned config (v2 query)
    const created = await call('POST', '/api/task-threads?taskThreadsV2=1', {
      localId: 'manual-pinned', text: 'Run manual task', config: { model: 'model-a', thoughtLevel: 'high' },
    })
    expect(created.status).toBe(200)
    const thread = taskThreadSchema.parse(created.json.taskThread)
    expect(thread.config).toEqual({ routingMode: 'pinned', model: 'model-a', thoughtLevel: 'high' })
    expect(readTurnInput(db, created.json.turn.id).routing).toEqual({
      routingMode: 'pinned', pinnedModel: 'model-a', pinnedThoughtLevel: 'high', complexityScore: undefined,
    })

    // Reject unknown model / invalid thought level
    expect((await call('PATCH', `/api/task-threads/${thread.sessionId}/config?taskThreadsV2=1`, { model: 'missing-model' })).status).toBe(409)
    expect((await call('PATCH', `/api/task-threads/${thread.sessionId}/config?taskThreadsV2=1`, { thoughtLevel: 'extreme' })).status).toBe(409)
    expect((await call('PATCH', `/api/task-threads/${thread.sessionId}/config?taskThreadsV2=1`, { model: 'model-b', thoughtLevel: 'low' })).status).toBe(409)

    // Switching to model-b clears thoughtLevel cleanly
    const switched = await call('PATCH', `/api/task-threads/${thread.sessionId}/config?taskThreadsV2=1`, { model: 'model-b' })
    expect(switched.status).toBe(200)
    expect(switched.json.taskThread.config).toEqual({ routingMode: 'pinned', model: 'model-b', thoughtLevel: null })
    expect(published.some((frame) => typeof frame === 'object' && frame !== null && 'type' in frame && frame.type === 'task_thread.updated')).toBe(true)

    // 3. Follow-up thread message freezes thread's model-b routing even when global config is pinned elsewhere
    saveSessionConfig(db, { ...readSessionConfig(db), routingMode: 'pinned', model: 'model-a', thoughtLevel: 'low' })
    const follow = await call('POST', `/api/task-threads/${thread.sessionId}/messages`, { localId: 'follow-1', text: 'Next step' })
    expect(follow.status).toBe(200)
    expect(readTurnInput(db, follow.json.turn.id).routing).toEqual({
      routingMode: 'pinned', pinnedModel: 'model-b', pinnedThoughtLevel: null, complexityScore: undefined,
    })

    // 4. Steer continuation freezes thread's routing (model-b), NOT global primary config (model-a)!
    const running = claimTask(db, primary, 'worker', epoch, now + 10)!
    expect(running.id).toBe(created.json.turn.id)
    const cancelled = beginCancellation(db, thread.sessionId, running.id, running.generation, now + 11, 'Switch focus')!
    const settled = settleCancellation(db, cancelled.task, now + 12, epoch, true)
    expect(settled?.successor).toBeDefined()
    expect(readTurnInput(db, settled!.successor!.id).routing).toEqual({
      routingMode: 'pinned', pinnedModel: 'model-b', pinnedThoughtLevel: null, complexityScore: undefined,
    })

    // Reverting thread to auto clears pinned model & thought level
    const auto = await call('PATCH', `/api/task-threads/${thread.sessionId}/config?taskThreadsV2=1`, { routingMode: 'auto' })
    expect(auto.status).toBe(200)
    expect(auto.json.taskThread.config).toEqual({ routingMode: 'auto', model: null, thoughtLevel: null })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('handles pending_start card creation, start, dismiss, re-fork, and direct message transition cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-pending-start-'))
  try {
    using db = openDatabase(join(dir, 'db.sqlite'))
    const primary = initializePrimary(db, now)
    const epoch = randomUUID()
    const attachments = createAttachmentStore(db, dir)
    saveSessionConfig(db, {
      routingMode: 'auto', model: null, thoughtLevel: null, providerVersion: '1.0',
      modelConfig: { configId: 'model', currentValue: 'model-a', options: [{ value: 'model-a', name: 'Model A' }] },
      thoughtLevelConfig: null,
    })
    saveModelCapability(db, '1.0', { modelId: 'model-a', thoughtOptions: null })

    // Create a primary batch with attachment
    const file = await attachments.upload('spec.txt', Buffer.from('spec content'), 'text/plain')
    const msg1 = admitPrimaryMessage(db, primary, { localId: 'p1', text: 'First context', attachmentIds: [file.id] }, {
      now, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    if (msg1.result !== 'created') throw new Error('expected msg1')
    const msg2 = admitPrimaryMessage(db, primary, { localId: 'p2', text: 'Second context' }, {
      now: now + 100, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    if (msg2.result !== 'created') throw new Error('expected msg2')
    const router = claimTask(db, primary, 'router', epoch, now + 1001)!

    // Router opens pending card
    const opened = commitRouterMutation(db, router, {
      action: 'open_task_thread', callId: 'open-1', title: 'Audit spec', initialBrief: 'Check all requirements carefully',
    }, now + 1002, {
      directory: (cwd) => ({ cwd, branchLabel: 'main' }), desktopEnabled: false, maxPromptBytes,
    })
    expect(opened?.result).toMatchObject({ launchState: 'pending' })
    expect(opened?.thread?.turn).toBeNull()
    expect(opened?.thread?.taskThread.status).toBe('pending_start')
    expect(opened?.thread?.taskThread.launchState).toBe('pending')
    expect(readRouterDecision(db, router.id)).toMatchObject({ phase: 'committed', committed_action: 'open_task_thread', target_turn_id: null })
    expect(listTaskThreads(db, primary, now + 30 * 86_400_000).map((t) => t.sessionId)).toContain(opened?.thread?.taskThread.sessionId ?? '')

    // Cannot compact a pending thread
    const pendingId = opened!.thread!.taskThread.sessionId
    expect(admitTaskThreadCompact(db, primary, pendingId, { localId: 'c-pending' }, { now: now + 1003, runEpoch: epoch }).result)
      .toBe('not_started')

    // Dismissing pending card cancels it and allows re-forking from source_message_id
    const dismissed = dismissTaskThreadInTransaction(db, primary, pendingId, now + 1004)
    expect(dismissed.result).toBe('dismissed')
    if (dismissed.result === 'dismissed') {
      expect(dismissed.taskThread.launchState).toBe('cancelled')
      expect(dismissed.taskThread.status).toBe('cancelled')
    }
    expect(dismissTaskThreadInTransaction(db, primary, pendingId, now + 1005).result).toBe('existing')
    expect(existingTaskThreadFromSource(db, primary, msg2.message.id, now + 1006)).toBeUndefined()
    expect(startTaskThreadInTransaction(db, primary, pendingId, {}, {
      now: now + 1007, runEpoch: epoch, desktopEnabled: false, maxPromptBytes,
    }).result).toBe('cancelled')

    // Re-open pending card from msg2 (fork allowed because earlier was cancelled!) and start via direct user message
    const reforked = transaction(db, () => createTaskThreadInTransaction(db, primary, {
      localId: 'refork', title: 'Reforked', fromMessageId: msg2.message.id,
    }, { now: now + 1010, runEpoch: epoch, maxPromptBytes, deferStart: true }, { key: 'router:refork', brief: 'Router brief context' }))
    if (reforked.result !== 'created') throw new Error('expected created')
    const directId = reforked.taskThread.sessionId
    const directMsg = admitTaskThreadMessage(db, directId, { localId: 'direct-1', text: 'Focus on section 3' }, {
      now: now + 1011, runEpoch: epoch, maxPromptBytes,
    })
    if (directMsg.result !== 'created') throw new Error('expected created')
    expect(directMsg.message.role).toBe('user')
    expect(directMsg.message.text).toBe('Focus on section 3')
    expect(findTaskThread(db, directId)?.launchState).toBe('started')
    expect(db.prepare('SELECT 1 FROM memory_distillation WHERE source_user_message_id = ?').get(directMsg.message.id)).toBeDefined()
    const ctx = readTaskContext(db, directMsg.turn)
    expect(ctx.threadBrief).toBe('Router brief context')
    expect(ctx.batchSources).toHaveLength(2)
    const blocks = await workerPrompt(db, dir, attachments, directMsg.turn, readTurnInput(db, directMsg.turn.id),
      undefined, false, false, false, undefined, ctx)
    expect(blocks.some((b) => b.type === 'text' && b._meta?.['hachimi/context'] === 'thread-brief' && b.text.includes('Router brief context'))).toBe(true)
    expect(blocks.some((b) => b.type === 'text' && b._meta?.['hachimi/context'] === 'attachment:spec.txt')).toBe(true)
    expect(blocks.some((b) => b.type === 'text' && b._meta?.['hachimi/context'] === 'origin' && b.text.includes('Focus on section 3'))).toBe(true)

    // Test explicit startTaskThreadInTransaction with config & cwd, plus idempotency
    const pending2 = transaction(db, () => createTaskThreadInTransaction(db, primary, {
      localId: 'p2-card', title: 'Pending 2',
    }, { now: now + 1020, runEpoch: epoch, maxPromptBytes, deferStart: true }, { key: 'router:p2', brief: 'Brief 2' }))
    if (pending2.result !== 'created') throw new Error('expected created')
    const started = startTaskThreadInTransaction(db, primary, pending2.taskThread.sessionId, {
      cwd: '/repo/project', config: { model: 'model-a' },
    }, {
      now: now + 1021, runEpoch: epoch, maxPromptBytes, directory: (cwd) => ({ cwd, branchLabel: 'feat/x' }),
    })
    if (started.result !== 'started') throw new Error('expected started')
    expect(started.taskThread.launchState).toBe('started')
    expect(started.taskThread.cwd).toBe('/repo/project')
    expect(started.taskThread.branchLabel).toBe('feat/x')
    expect(started.taskThread.config).toEqual({ routingMode: 'pinned', model: 'model-a', thoughtLevel: null })
    expect(readTurnInput(db, started.turn.id).routing).toEqual({
      routingMode: 'pinned', pinnedModel: 'model-a', pinnedThoughtLevel: null, complexityScore: undefined,
    })
    const replayStart = startTaskThreadInTransaction(db, primary, pending2.taskThread.sessionId, {}, {
      now: now + 1022, runEpoch: epoch, maxPromptBytes,
    })
    expect(replayStart.result).toBe('existing')
    if (replayStart.result === 'existing') expect(replayStart.turn?.id).toBe(started.turn.id)
    expect(dismissTaskThreadInTransaction(db, primary, pending2.taskThread.sessionId, now + 1023).result).toBe('started')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('runs /compact on cold path with summary capsule + privacy forgetting invalidation + fallback cache reset', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-compact-cold-'))
  try {
    using db = openDatabase(join(dir, 'db.sqlite'))
    const primary = initializePrimary(db, now)
    const epoch = randomUUID()
    const events = createGatewayEvents()
    const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), new AbortController().signal, 60_000, () => {})
    const attachments = createAttachmentStore(db, dir)
    try {
      const created = transaction(db, () => createTaskThreadInTransaction(db, primary, {
        localId: 'cold-1', title: 'Cold compact thread', text: 'First user question about architecture',
      }, { now, runEpoch: epoch, maxPromptBytes }, { key: 'client:cold-1' }))
      if (created.result !== 'created') throw new Error('expected created')
      const threadId = created.taskThread.sessionId
      const t1 = claimTask(db, primary, 'worker', epoch, now + 1)!
      completeTask(db, t1, 'completed', now + 2, null, { text: 'First detailed architecture answer.', attachments: [] })

      // Cannot compact while an active turn exists
      const f1 = admitTaskThreadMessage(db, threadId, { localId: 'f1', text: 'Followup' }, { now: now + 3, runEpoch: epoch, maxPromptBytes })
      if (f1.result !== 'created') throw new Error('expected created')
      expect(admitTaskThreadCompact(db, primary, threadId, { localId: 'c1' }, { now: now + 4, runEpoch: epoch }).result).toBe('busy')
      const t2 = claimTask(db, primary, 'worker', epoch, now + 5)!
      completeTask(db, t2, 'completed', now + 6, null, { text: 'Second detailed answer.', attachments: [] })

      const nudges: string[] = []
      const threads = createTaskThreadOrchestrator({
        db, sessionId: primary, epoch, events, shutdown: new AbortController().signal,
        attachmentsEnabled: true, workerEnabled: true, desktopEnabled: false,
        timeline() {}, admitted() {}, stop() { throw new Error('unexpected stop') },
        nudgeMemory(id) { nudges.push(id) },
      })
      const request = { localId: 'compact-1', instructions: 'Keep file paths' }
      const compact1 = threads.compact(threadId, request)
      if (!compact1.turn) throw new Error('expected compact turn')
      expect(threads.compact(threadId, request).turn?.id).toBe(compact1.turn.id)
      expect(() => threads.compact(threadId, { ...request, instructions: 'Different' })).toThrow()
      expect(nudges).toEqual([threadId])
      await threads.close()

      const inferCalls: string[] = []
      const worker = createPrimaryWorker({
        db, events, permissions, workspace: dir, fake: false, desktopAutomationEnabled: false,
        attachments, modelRouter: new AdaptiveModelRouter(db),
        memoryChannel: {
          available: () => true,
          async infer(_tier: unknown, prompt: string) {
            inferCalls.push(prompt)
            return '精简摘要：已确定架构方案，待修改 src/index.ts。'
          },
        } as unknown as NonNullable<Parameters<typeof createPrimaryWorker>[0]['memoryChannel']>,
        executor: { async execute() { throw new Error('cold compact must not invoke ACP executor') }, async close() {} },
      })
      const compactTask = claimTask(db, primary, 'worker', epoch, now + 9)!
      expect(compactTask.id).toBe(compact1.turn.id)
      const outcome = await worker.execute(compactTask, new AbortController().signal, { drained: true })
      expect(outcome.status).toBe('completed')
      expect(outcome.compactNotice).toBe('已完成上下文压缩，后续对话将基于精简上下文继续')
      expect(inferCalls).toHaveLength(1)
      expect(inferCalls[0]).toContain('Keep file paths')
      expect(inferCalls[0]).toContain('First detailed architecture answer.')

      const settled = completeTask(db, compactTask, 'completed', now + 10, null, undefined, false, outcome.compactNotice)
      expect(settled?.message?.kind).toBe('system_notice')
      expect(settled?.message?.text).toContain('已完成上下文压缩，后续对话将基于精简上下文继续')
      expect(db.prepare("SELECT count(*) AS n FROM messages WHERE turn_id = ? AND kind = 'worker_result'").get(compactTask.id)?.n).toBe(0)
      expect(db.prepare("SELECT count(*) AS n FROM delivery_outbox WHERE kind = 'done' AND dedupe_key = ?").get(compactTask.id)?.n).toBe(0)
      // Does NOT overwrite worker_handoffs with an empty row
      expect(db.prepare('SELECT count(*) AS n FROM worker_handoffs WHERE worker_turn_id = ?').get(compactTask.id)?.n).toBe(0)
      expect(db.prepare('SELECT count(*) AS n FROM model_arm_feedback WHERE turn_id = ?').get(compactTask.id)?.n).toBe(0)

      // Next real Worker turn consumes compacted context and skips raw pre-compaction history!
      const nextMsg = admitTaskThreadMessage(db, threadId, { localId: 'after-compact', text: 'Continue with index.ts' }, {
        now: now + 11, runEpoch: epoch, maxPromptBytes,
      })
      if (nextMsg.result !== 'created') throw new Error('expected next msg')
      const nextTurn = claimTask(db, primary, 'worker', epoch, now + 12)!
      const chainId = String(db.prepare('SELECT chain_id FROM task_chain_turns WHERE turn_id = ?').get(nextTurn.id)?.chain_id)
      const capsule = workerCapsule(db, chainId, nextTurn, true)
      expect(capsule).toContain('精简摘要：已确定架构方案，待修改 src/index.ts。')
      expect(readTaskContext(db, nextTurn).history).toEqual([])
      const promptBlocks = await workerPrompt(db, dir, attachments, nextTurn, readTurnInput(db, nextTurn.id),
        undefined, false, false, false, undefined, readTaskContext(db, nextTurn), undefined, undefined, capsule)
      expect(promptBlocks.some((b) => b.type === 'text' && b._meta?.['hachimi/context'] === 'worker-handoff' && b.text.includes('精简摘要'))).toBe(true)

      // Memory forgetting invalidates stale compact summary
      importLegacyMemory(db, [{ key: 'user', content: 'Sensitive preference', revision: 1, updatedAtMs: now }], 1)
      const [item] = readMemory(db).items
      forgetMemoryItem(db, item!.id, now + 20)
      expect(readValidTaskThreadCompaction(db, threadId, nextTurn.inputWatermarkSeq)).toBeUndefined()
      expect(workerCapsule(db, chainId, nextTurn, true)).not.toContain('精简摘要')

      // Thread with no prior history / no memory channel emits cache reset notice
      const freshThread = transaction(db, () => createTaskThreadInTransaction(db, primary, {
        localId: 'cold-empty', title: 'Empty compact', text: 'Only active',
      }, { now: now + 30, runEpoch: epoch, maxPromptBytes }, { key: 'client:cold-empty' }))
      if (freshThread.result !== 'created') throw new Error('expected created')
      const activeT = claimTask(db, primary, 'worker', epoch, now + 31)!
      completeTask(db, activeT, 'cancelled', now + 32, '已停止')
      const compactEmpty = admitTaskThreadCompact(db, primary, freshThread.taskThread.sessionId, { localId: 'c-empty' }, {
        now: now + 33, runEpoch: epoch,
      })
      if (compactEmpty.result !== 'created') throw new Error('expected compact')
      const emptyTask = claimTask(db, primary, 'worker', epoch, now + 34)!
      const emptyWorker = createPrimaryWorker({
        db, events, permissions, workspace: dir, fake: false, desktopAutomationEnabled: false,
        attachments, modelRouter: new AdaptiveModelRouter(db),
        executor: { async execute() { throw new Error('unused') }, async close() {} },
      })
      const emptyOutcome = await emptyWorker.execute(emptyTask, new AbortController().signal, { drained: true })
      expect(emptyOutcome.status).toBe('completed')
      expect(emptyOutcome.compactNotice).toBe('当前会话缓存已重置，下次对话将自动以精简上下文启动')
    } finally {
      permissions.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('runs /compact on hot ACP binding path, updates context tokens, and resumes compacted session on next turn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-compact-hot-'))
  try {
    using db = openDatabase(join(dir, 'db.sqlite'))
    const primary = initializePrimary(db, now)
    const epoch = randomUUID()
    const events = createGatewayEvents()
    const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), new AbortController().signal, 60_000, () => {})
    const attachments = createAttachmentStore(db, dir)
    const cache = await gatewaySessionCache(db, dir, gatewayOptions({
      FAKE_AGY_SCENARIO: join(dir, 'scenario.json'),
      FAKE_AGY_DUMP: join(dir, 'dump.json'),
      FAKE_AGY_GATE_DIR: dir,
      HACHIMI_AGY: process.execPath,
      HACHIMI_APNS_URL: 'http://127.0.0.1:8788',
      HACHIMI_DATABASE: join(dir, 'db.sqlite'),
      HACHIMI_DATA_DIR: dir,
      HACHIMI_AUTH_TOKEN: 'tok',
      HACHIMI_WORKSPACE: dir,
    }))
    try {
      const created = transaction(db, () => createTaskThreadInTransaction(db, primary, {
        localId: 'hot-1', title: 'Hot compact', text: 'First turn',
      }, { now, runEpoch: epoch, maxPromptBytes }, { key: 'client:hot-1' }))
      if (created.result !== 'created') throw new Error('expected created')
      const threadId = created.taskThread.sessionId
      const t1 = claimTask(db, primary, 'worker', epoch, now + 1)!
      importLegacyMemory(db, [{ key: 'user', content: '忘记前可见', revision: 1, updatedAtMs: now }], 1)

      let coldSeedAttempts = 0
      const executed: Array<{ path: string; text: string; mcpCount: number }> = []
      const acpSession = randomUUID()
      const identity = await cache.identity('local')
      const worker = createPrimaryWorker({
        db, events, permissions, workspace: dir, fake: true, sessionCache: cache, desktopAutomationEnabled: false,
        attachments, modelRouter: new AdaptiveModelRouter(db),
        executor: {
          sessionCacheBackend: 'local',
          async execute(turn) {
            const cont = turn.continuation!
            const path = cont.activation.sessionId ? 'resume' : 'new'
            const handle = await cache.local.activate(cont.activation, true)
            const setup = {
              path: path as 'new' | 'resume',
              sessionId: cont.activation.sessionId ?? acpSession,
              providerVersion: '1.0',
              model: 'gemini-4-hydrogen',
              thought: 'low',
              processId: 'proc-1',
              processGeneration: 1,
            }
            const blocks = await cont.blocks(path === 'resume' ? 'delta' : 'seed')
            await cont.verifyIdentity?.()
            cont.onPrepared(setup)
            turn.onNegotiated?.({
              model: 'gemini-4-hydrogen', thoughtLevel: 'low', modelConfig: null, thoughtLevelConfig: null, providerVersion: '1.0',
            }, {
              model: 'gemini-4-hydrogen', thoughtLevel: 'low', modelConfig: null, thoughtLevelConfig: null,
            })
            if (path === 'new' && ++coldSeedAttempts === 1) {
              // Forget between block construction and the final synchronous ACP send guard.
              expect(forgetMemoryItem(db, 'u1', now + 1)).toBeDefined()
              expect(() => cont.beforePrompt(setup)).toThrow('worker_privacy_changed')
              cont.onQuiescent({ setup, sent: false, drained: true, cached: await handle.finish(undefined, false) })
              return 'failed'
            }
            cont.beforePrompt(setup)
            executed.push({
              path,
              text: blocks.map((b) => b.type === 'text' ? b.text : '').join('\n'),
              mcpCount: turn.mcpServers?.length ?? 0,
            })
            await turn.onUpdate({ type: 'agent_message_chunk', sessionId: turn.sessionId, text: path === 'resume' && blocks[0]?.type === 'text' && blocks[0].text.startsWith('/compact') ? 'Compacted.' : 'Worker reply' })
            const nextTokens = blocks[0]?.type === 'text' && blocks[0].text.startsWith('/compact') ? 12_000 : 80_000
            const convDir = join(handle.home, '.fake-agy', 'sessions')
            await mkdir(convDir, { recursive: true, mode: 0o700 })
            await writeFile(join(convDir, setup.sessionId + '.json'), JSON.stringify({ sessionId: setup.sessionId }), { mode: 0o600 })
            const cached = await handle.finish(setup.sessionId)
            cont.onQuiescent({
              setup, sent: true, drained: true, cached, modelCallMs: Date.now(), contextTokens: nextTokens,
            })
            return 'completed'
          },
          async close() {},
        },
      })

      // Seed turn establishes ready binding with 80k tokens
      const r1 = await worker.execute(t1, new AbortController().signal, { drained: true })
      expect(r1.status).toBe('completed')
      expect(coldSeedAttempts).toBe(2)
      completeTask(db, t1, 'completed', now + 2, null, r1.reply)
      const binding1 = db.prepare("SELECT status, estimated_context_tokens, agy_session_id FROM session_bindings WHERE status='ready'").get()
      expect(db.prepare("SELECT agy_session_id FROM session_bindings WHERE status='invalid'").all()).toEqual([{ agy_session_id: null }])
      expect(binding1).toEqual({ status: 'ready', estimated_context_tokens: 80_000, agy_session_id: acpSession })

      // Hot /compact resumes the existing ACP session and reduces tokens to 12k
      const compactReq = admitTaskThreadCompact(db, primary, threadId, { localId: 'hot-compact', instructions: 'Keep API surface' }, {
        now: now + 3, runEpoch: epoch,
      })
      if (compactReq.result !== 'created') throw new Error('expected compact')
      const tCompact = claimTask(db, primary, 'worker', epoch, now + 4)!
      const rCompact = await worker.execute(tCompact, new AbortController().signal, { drained: true })
      expect(rCompact.status).toBe('completed')
      expect(rCompact.compactNotice).toBe('已完成上下文压缩（当前约 12k tokens）')
      completeTask(db, tCompact, 'completed', now + 5, null, undefined, false, rCompact.compactNotice)
      expect(executed[1]).toEqual({ path: 'resume', text: '/compact Keep API surface', mcpCount: 0 })
      const binding2 = db.prepare("SELECT status, estimated_context_tokens, agy_session_id FROM session_bindings WHERE status='ready'").get()
      expect(binding2).toEqual({ status: 'ready', estimated_context_tokens: 12_000, agy_session_id: acpSession })
      expect(identity.account).toBeTruthy()

      // Next real turn resumes the compacted ACP session!
      const follow = admitTaskThreadMessage(db, threadId, { localId: 'hot-follow', text: 'Next turn after compact' }, {
        now: now + 6, runEpoch: epoch, maxPromptBytes,
      })
      if (follow.result !== 'created') throw new Error('expected follow')
      const t2 = claimTask(db, primary, 'worker', epoch, now + 7)!
      const r2 = await worker.execute(t2, new AbortController().signal, { drained: true })
      expect(r2.status).toBe('completed')
      expect(executed[2]?.path).toBe('resume')
      expect(executed[2]?.text).toContain('Next turn after compact')
    } finally {
      permissions.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('H3: cold /compact chunks oversized messages without losing tail text and never advances watermark past unseen decisions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-compact-h3-'))
  try {
    using db = openDatabase(join(dir, 'db.sqlite'))
    const primary = initializePrimary(db, now)
    const epoch = randomUUID()
    const events = createGatewayEvents()
    const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), new AbortController().signal, 60_000, () => {})
    const attachments = createAttachmentStore(db, dir)
    try {
      const tailMarker = 'OVERSIZED_TAIL_CONSTRAINT_NEVER_DROP'
      const created = transaction(db, () => createTaskThreadInTransaction(db, primary, {
        localId: 'h3-thread', title: 'Large earlier message', text: 'A'.repeat(30 * 1024) + '\n' + tailMarker,
      }, { now, runEpoch: epoch, maxPromptBytes }, { key: 'client:h3-thread' }))
      if (created.result !== 'created') throw new Error('expected created')
      const threadId = created.taskThread.sessionId
      const t1 = claimTask(db, primary, 'worker', epoch, now + 1)!
      completeTask(db, t1, 'completed', now + 2, null, { text: 'Initial 30KB turn ack.', attachments: [] })

      const decisionText = 'CRITICAL USER DECISION: Deploy exclusively to eu-central-1'
      const f1 = admitTaskThreadMessage(db, threadId, { localId: 'h3-decision', text: decisionText }, {
        now: now + 3, runEpoch: epoch, maxPromptBytes,
      })
      if (f1.result !== 'created') throw new Error('expected created')
      const t2 = claimTask(db, primary, 'worker', epoch, now + 4)!
      completeTask(db, t2, 'completed', now + 5, null, { text: 'Decision recorded.', attachments: [] })

      // 1) If inference stops after chunk 1 (mid-oversized-message), watermark must NOT advance
      const partialReq = admitTaskThreadCompact(db, primary, threadId, { localId: 'h3-compact-partial' }, {
        now: now + 6, runEpoch: epoch,
      })
      if (partialReq.result !== 'created') throw new Error('expected compact')
      const partialTask = claimTask(db, primary, 'worker', epoch, now + 7)!
      let partialCalls = 0
      const partialWorker = createPrimaryWorker({
        db, events, permissions, workspace: dir, fake: false, desktopAutomationEnabled: false,
        attachments, modelRouter: new AdaptiveModelRouter(db),
        memoryChannel: {
          available: () => true,
          async infer() {
            partialCalls++
            return partialCalls === 1 ? '仅覆盖第一段' : ''
          },
        } as unknown as NonNullable<Parameters<typeof createPrimaryWorker>[0]['memoryChannel']>,
        executor: { async execute() { throw new Error('unused') }, async close() {} },
      })
      const partialOutcome = await partialWorker.execute(partialTask, new AbortController().signal, { drained: true })
      expect(partialOutcome.status).toBe('completed')
      expect(readValidTaskThreadCompaction(db, threadId, Number.MAX_SAFE_INTEGER)).toBeUndefined()
      completeTask(db, partialTask, 'completed', now + 7, null, undefined, false, partialOutcome.compactNotice)

      // 2) Full chunked pass receives the tail marker of the 30KB message AND stops cleanly before unseen later chunks if inference stops at chunk 3
      const compactReq = admitTaskThreadCompact(db, primary, threadId, { localId: 'h3-compact' }, {
        now: now + 8, runEpoch: epoch,
      })
      if (compactReq.result !== 'created') throw new Error('expected compact')
      const compactTask = claimTask(db, primary, 'worker', epoch, now + 9)!

      const prompts: string[] = []
      const worker = createPrimaryWorker({
        db, events, permissions, workspace: dir, fake: false, desktopAutomationEnabled: false,
        attachments, modelRouter: new AdaptiveModelRouter(db),
        memoryChannel: {
          available: () => true,
          async infer(_tier: unknown, prompt: string) {
            prompts.push(prompt)
            if (prompts.length > 2) return ''
            return `摘要段 ${prompts.length}`
          },
        } as unknown as NonNullable<Parameters<typeof createPrimaryWorker>[0]['memoryChannel']>,
        executor: { async execute() { throw new Error('unused') }, async close() {} },
      })
      const outcome = await worker.execute(compactTask, new AbortController().signal, { drained: true })
      expect(outcome.status).toBe('completed')
      expect(prompts.length).toBeGreaterThanOrEqual(2)
      expect(prompts.some((p) => p.includes(tailMarker))).toBe(true)
      expect(prompts.slice(0, 2).every((p) => !p.includes(decisionText))).toBe(true)
      completeTask(db, compactTask, 'completed', now + 9, null, undefined, false, outcome.compactNotice)

      const firstUserSeq = Number(db.prepare('SELECT seq FROM messages WHERE id = ?').get(created.message.id)?.seq)
      const compaction = readValidTaskThreadCompaction(db, threadId, Number.MAX_SAFE_INTEGER)
      expect(compaction?.watermarkSeq).toBe(firstUserSeq)

      const nextMsg = admitTaskThreadMessage(db, threadId, { localId: 'h3-next', text: 'Proceed with deployment' }, {
        now: now + 10, runEpoch: epoch, maxPromptBytes,
      })
      if (nextMsg.result !== 'created') throw new Error('expected next')
      const nextTurn = claimTask(db, primary, 'worker', epoch, now + 11)!
      const nextHistory = readTaskContext(db, nextTurn).history
      expect(nextHistory.some(({ text }) => text.includes(decisionText))).toBe(true)
    } finally {
      permissions.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('H4: forgetting a memory item during cold compaction aborts saving stale summary under the new privacy revision', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-compact-h4-'))
  try {
    using db = openDatabase(join(dir, 'db.sqlite'))
    const primary = initializePrimary(db, now)
    const epoch = randomUUID()
    const events = createGatewayEvents()
    const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), new AbortController().signal, 60_000, () => {})
    const attachments = createAttachmentStore(db, dir)
    try {
      importLegacyMemory(db, [{ key: 'user', content: 'Secret preference to forget', revision: 1, updatedAtMs: now }], 1)
      const [item] = readMemory(db).items
      const created = transaction(db, () => createTaskThreadInTransaction(db, primary, {
        localId: 'h4-thread', title: 'Race compact', text: 'Work with secret preference',
      }, { now, runEpoch: epoch, maxPromptBytes }, { key: 'client:h4-thread' }))
      if (created.result !== 'created') throw new Error('expected created')
      const threadId = created.taskThread.sessionId
      const t1 = claimTask(db, primary, 'worker', epoch, now + 1)!
      completeTask(db, t1, 'completed', now + 2, null, { text: 'Used secret preference.', attachments: [] })

      const compactReq = admitTaskThreadCompact(db, primary, threadId, { localId: 'h4-compact' }, { now: now + 3, runEpoch: epoch })
      if (compactReq.result !== 'created') throw new Error('expected compact')
      const compactTask = claimTask(db, primary, 'worker', epoch, now + 4)!

      const worker = createPrimaryWorker({
        db, events, permissions, workspace: dir, fake: false, desktopAutomationEnabled: false,
        attachments, modelRouter: new AdaptiveModelRouter(db),
        memoryChannel: {
          available: () => true,
          async infer() {
            // Simulate user forgetting a memory item while compaction inference is in flight
            forgetMemoryItem(db, item!.id, now + 5)
            return 'Contains stale secret preference summary'
          },
        } as unknown as NonNullable<Parameters<typeof createPrimaryWorker>[0]['memoryChannel']>,
        executor: { async execute() { throw new Error('unused') }, async close() {} },
      })
      const outcome = await worker.execute(compactTask, new AbortController().signal, { drained: true })
      expect(outcome.status).toBe('completed')
      expect(outcome.compactNotice).toBe('当前会话缓存已重置，下次对话将自动以精简上下文启动')
      expect(db.prepare('SELECT count(*) AS n FROM task_thread_compactions WHERE session_id = ?').get(threadId)?.n).toBe(0)
      expect(readValidTaskThreadCompaction(db, threadId)).toBeUndefined()
    } finally {
      permissions.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('H5 & M1: hot /compact rejects revoked connectors via real MCP signature and preserves committed memory revision across compact', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-compact-h5-m1-'))
  try {
    using db = openDatabase(join(dir, 'db.sqlite'))
    const primary = initializePrimary(db, now)
    const epoch = randomUUID()
    const events = createGatewayEvents()
    const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), new AbortController().signal, 60_000, () => {})
    const attachments = createAttachmentStore(db, dir)
    const keys = join(dir, 'keys.json')
    writeFileSync(keys, JSON.stringify({ currentKeyId: 'fixture', keys: { fixture: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    const vault = createVaultStore(dir, keys)
    const broker = await createMcpBroker({ db, runEpoch: epoch, events, permissions, vault })
    const cache = await gatewaySessionCache(db, dir, gatewayOptions({
      FAKE_AGY_SCENARIO: join(dir, 'scenario.json'),
      FAKE_AGY_DUMP: join(dir, 'dump.json'),
      FAKE_AGY_GATE_DIR: dir,
      HACHIMI_AGY: process.execPath,
      HACHIMI_APNS_URL: 'http://127.0.0.1:8788',
      HACHIMI_DATABASE: join(dir, 'db.sqlite'),
      HACHIMI_DATA_DIR: dir,
      HACHIMI_AUTH_TOKEN: 'tok',
      HACHIMI_WORKSPACE: dir,
    }))
    try {
      broker.publishConnector({
        id: 'acc-1', connectionId: 'conn-1', label: 'Connector 1', endpoint: 'https://mcp.test/mcp',
        credentials: () => ({}),
        tools: [{ name: 'read_a', description: 'Read A', inputSchema: { type: 'object' }, action: 'read_a', access: 'read', transport: 'mcp', outputFields: {} }],
        async execute() { return { ok: true, data: 'ok' } },
      })

      const initialFact = randomUUID()
      importLegacyMemory(db, [{ key: 'soul', content: initialFact, revision: 1, updatedAtMs: now }], 1)
      const created = transaction(db, () => createTaskThreadInTransaction(db, primary, {
        localId: 'h5-m1', title: 'Hot compact checks', text: 'First turn with connector',
      }, { now, runEpoch: epoch, maxPromptBytes }, { key: 'client:h5-m1' }))
      if (created.result !== 'created') throw new Error('expected created')
      const threadId = created.taskThread.sessionId
      const t1 = claimTask(db, primary, 'worker', epoch, now + 1)!

      const acpSession = randomUUID()
      const deltaBlocks: Array<{ text: string }[]> = []
      const executorCalls: string[] = []
      let cancelNext = false
      const worker = createPrimaryWorker({
        db, events, permissions, workspace: dir, fake: true, sessionCache: cache, desktopAutomationEnabled: false,
        attachments, broker, modelRouter: new AdaptiveModelRouter(db),
        executor: {
          sessionCacheBackend: 'local',
          async execute(turn) {
            const cont = turn.continuation!
            const path = cont.activation.sessionId ? 'resume' : 'new'
            const handle = await cache.local.activate(cont.activation, true)
            const setup = {
              path: path as 'new' | 'resume',
              sessionId: cont.activation.sessionId ?? acpSession,
              providerVersion: '1.0', model: 'gemini-4-hydrogen', thought: 'low', processId: 'proc-1', processGeneration: 1,
            }
            const blocks = await cont.blocks(path === 'resume' ? 'delta' : 'seed')
            executorCalls.push(path + ':' + blocks.map((b) => b.type === 'text' ? b.text : '').join('\n'))
            if (path === 'resume') {
              deltaBlocks.push(blocks.flatMap((b) => b.type === 'text' ? [{ text: b.text }] : []))
            }
            await cont.verifyIdentity?.()
            cont.onPrepared(setup)
            turn.onNegotiated?.({
              model: 'gemini-4-hydrogen', thoughtLevel: 'low', modelConfig: null, thoughtLevelConfig: null, providerVersion: '1.0',
            }, {
              model: 'gemini-4-hydrogen', thoughtLevel: 'low', modelConfig: null, thoughtLevelConfig: null,
            })
            cont.beforePrompt(setup)
            await turn.onUpdate({ type: 'agent_message_chunk', sessionId: turn.sessionId, text: 'Ok' })
            const convDir = join(handle.home, '.fake-agy', 'sessions')
            await mkdir(convDir, { recursive: true, mode: 0o700 })
            await writeFile(join(convDir, setup.sessionId + '.json'), JSON.stringify({ sessionId: setup.sessionId }), { mode: 0o600 })
            const cached = await handle.finish(setup.sessionId)
            cont.onQuiescent({ setup, sent: true, drained: true, cached, modelCallMs: Date.now(), contextTokens: 10_000 })
            if (cancelNext) {
              cancelNext = false
              return 'cancelled'
            }
            return 'completed'
          },
          async close() {},
        },
      })

      const r1 = await worker.execute(t1, new AbortController().signal, { drained: true })
      expect(r1.status).toBe('completed')
      completeTask(db, t1, 'completed', now + 2, null, r1.reply)
      const homeScope = String(db.prepare("SELECT home_scope FROM session_bindings WHERE status = 'ready'").get()?.home_scope)
      expect(committedWorkerMemoryRevision(db, homeScope)).toBe(1)

      // M1: Add a memory item AFTER turn 1 (memory_revision -> 2), then run hot /compact!
      importLegacyMemory(db, [{ key: 'user', content: 'Remember to output concise bullet points', revision: 2, updatedAtMs: now + 3 }], 2)
      saveState(db, 'memory_revision', '2')
      const compact1 = admitTaskThreadCompact(db, primary, threadId, { localId: 'm1-compact' }, { now: now + 4, runEpoch: epoch })
      if (compact1.result !== 'created') throw new Error('expected compact')
      const tCompact1 = claimTask(db, primary, 'worker', epoch, now + 5)!
      expect(tCompact1.memoryRevision).toBe(2)
      const rCompact1 = await worker.execute(tCompact1, new AbortController().signal, { drained: true })
      expect(rCompact1.status).toBe('completed')
      completeTask(db, tCompact1, 'completed', now + 6, null, undefined, false, rCompact1.compactNotice)
      // Committed memory revision on the binding MUST remain 1 (not bumped to 2 by /compact)
      expect(committedWorkerMemoryRevision(db, homeScope)).toBe(1)

      const pending = () => db.prepare('SELECT memory_reseed_pending AS pending FROM session_bindings WHERE home_scope=?').get(homeScope)?.pending
      expect(pending()).toBe(1)
      cancelNext = true
      admitTaskThreadMessage(db, threadId, { localId: 'cancel-reseed', text: 'interrupted follow-up' }, {
        now: now + 7, runEpoch: epoch, maxPromptBytes,
      })
      const interrupted = claimTask(db, primary, 'worker', epoch, now + 7)!
      const cancelled = await worker.execute(interrupted, new AbortController().signal, { drained: true })
      expect(cancelled.status).toBe('cancelled')
      completeTask(db, interrupted, 'cancelled', now + 7, null)
      expect(deltaBlocks.at(-1)?.some(({ text }) => text.includes(initialFact))).toBe(true)
      expect(pending()).toBe(1)

      // Next real turn resumes and MUST receive the revision-2 memory item in its delta blocks!
      const follow = admitTaskThreadMessage(db, threadId, { localId: 'm1-follow', text: 'Next turn' }, {
        now: now + 7, runEpoch: epoch, maxPromptBytes,
      })
      if (follow.result !== 'created') throw new Error('expected follow')
      const t2 = claimTask(db, primary, 'worker', epoch, now + 8)!
      const r2 = await worker.execute(t2, new AbortController().signal, { drained: true })
      expect(r2.status).toBe('completed')
      completeTask(db, t2, 'completed', now + 9, null, r2.reply)
      expect(deltaBlocks.at(-1)?.some(({ text }) => text.includes('Remember to output concise bullet points'))).toBe(true)

      expect(deltaBlocks.at(-1)?.some(({ text }) => text.includes(initialFact))).toBe(true)
      expect(pending()).toBe(0)

      // H5: Now revoke connector acc-1 and run /compact — MUST invalidate stale binding and fall back cleanly!
      broker.disconnectAccount('acc-1')
      const callsBefore = executorCalls.length
      const compact2 = admitTaskThreadCompact(db, primary, threadId, { localId: 'h5-compact' }, { now: now + 10, runEpoch: epoch })
      if (compact2.result !== 'created') throw new Error('expected compact2')
      const tCompact2 = claimTask(db, primary, 'worker', epoch, now + 11)!
      const rCompact2 = await worker.execute(tCompact2, new AbortController().signal, { drained: true })
      expect(rCompact2.status).toBe('completed')
      expect(rCompact2.compactNotice).toBe('当前会话缓存已重置，下次对话将自动以精简上下文启动')
      expect(executorCalls).toHaveLength(callsBefore)
      expect(db.prepare('SELECT status, invalidation_reason FROM session_bindings WHERE home_scope = ?').get(homeScope))
        .toEqual({ status: 'invalid', invalidation_reason: 'worker_permissions_changed' })
    } finally {
      await broker.close()
      permissions.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('H6, M2 & M6: projects taskThreads=1 vs taskThreads=2, passes attachment-only origin on batch fork, and emits config.updated only on real capability changes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-h6-m2-m6-'))
  try {
    using db = openDatabase(join(dir, 'db.sqlite'))
    const primary = initializePrimary(db, now)
    const epoch = randomUUID()
    const events = createGatewayEvents()
    const attachments = createAttachmentStore(db, dir)
    const shutdown = new AbortController()
    saveSessionConfig(db, {
      routingMode: 'auto', model: null, thoughtLevel: null, providerVersion: '1.0',
      modelConfig: { configId: 'model', currentValue: 'model-a', options: [{ value: 'model-a', name: 'Model A' }] },
      thoughtLevelConfig: null,
    })

    // M2: attachment-only first message starting a pending thread with inherited batchSources
    const f1 = await attachments.upload('a.txt', Buffer.from('A'), 'text/plain')
    const f2 = await attachments.upload('b.txt', Buffer.from('B'), 'text/plain')
    const p1 = admitPrimaryMessage(db, primary, { localId: 'm2-p1', text: 'Batch one' }, {
      now, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    const p2 = admitPrimaryMessage(db, primary, { localId: 'm2-p2', text: 'Batch two' }, {
      now: now + 100, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    if (p1.result !== 'created' || p2.result !== 'created') throw new Error('expected primary batch')
    const router = claimTask(db, primary, 'router', epoch, now + 1001)!
    const opened = commitRouterMutation(db, router, {
      action: 'open_task_thread', callId: 'open-m2', title: 'Pending batch fork', initialBrief: 'Continue batch',
    }, now + 1002, {
      directory: (cwd) => ({ cwd, branchLabel: null }), desktopEnabled: false, maxPromptBytes,
    })
    const pendingId = opened!.thread!.taskThread.sessionId
    const attachOnly = admitTaskThreadMessage(db, pendingId, { localId: 'm2-attach-only', attachmentIds: [f1.id, f2.id] }, {
      now: now + 1003, runEpoch: epoch, maxPromptBytes,
    })
    if (attachOnly.result !== 'created') throw new Error('expected attachOnly')
    const m2Ctx = readTaskContext(db, attachOnly.turn)
    expect(m2Ctx.batchSources).toHaveLength(2)
    expect(m2Ctx.hasDirectOrigin).toBe(true)
    expect(m2Ctx.originText).toBe('')
    const m2Blocks = await workerPrompt(db, dir, attachments, attachOnly.turn, readTurnInput(db, attachOnly.turn.id),
      undefined, false, false, false, undefined, m2Ctx)
    expect(m2Blocks.some((b) => b.type === 'text' && b._meta?.['hachimi/context'] === 'attachment:a.txt')).toBe(true)
    expect(m2Blocks.some((b) => b.type === 'text' && b._meta?.['hachimi/context'] === 'attachment:b.txt')).toBe(true)
    expect(m2Blocks.some((b) => b.type === 'text' && b._meta?.['hachimi/context'] === 'origin')).toBe(true)

    // H6: taskThreads=1 strips launchState & config and maps pending_start -> idle, while taskThreads=2 preserves them
    const pending2 = transaction(db, () => createTaskThreadInTransaction(db, primary, {
      localId: 'h6-pending', title: 'Still pending',
    }, { now: now + 1010, runEpoch: epoch, maxPromptBytes, deferStart: true }, { key: 'router:h6' }))
    if (pending2.result !== 'created') throw new Error('expected pending2')

    const v1Frames: unknown[] = []
    const v2Frames: unknown[] = []
    const sub1 = events.subscribe((frame) => v1Frames.push(frame), 'active', () => true, 2, 1)
    const sub2 = events.subscribe((frame) => v2Frames.push(frame), 'active', () => true, 2, 2)
    events.persistent({ type: 'task_thread.updated', taskThread: pending2.taskThread })
    events.persistent({ type: 'message.created', message: pending2.anchor })
    sub1.close()
    sub2.close()
    expect(v1Frames[0]).toMatchObject({ type: 'task_thread.updated', taskThread: { status: 'idle' } })
    expect((v1Frames[0] as { taskThread: Record<string, unknown> }).taskThread).not.toHaveProperty('launchState')
    expect((v1Frames[0] as { taskThread: Record<string, unknown> }).taskThread).not.toHaveProperty('config')
    expect((v1Frames[1] as { message: { taskThread: Record<string, unknown> } }).message.taskThread.status).toBe('idle')
    expect((v1Frames[1] as { message: { taskThread: Record<string, unknown> } }).message.taskThread).not.toHaveProperty('launchState')
    expect(v2Frames[0]).toMatchObject({
      type: 'task_thread.updated',
      taskThread: { status: 'pending_start', launchState: 'pending', config: { routingMode: 'auto', model: null, thoughtLevel: null } },
    })

    const taskThreads = createTaskThreadOrchestrator({
      db, sessionId: primary, epoch, events, shutdown: shutdown.signal,
      attachmentsEnabled: true, workerEnabled: true, desktopEnabled: false,
      timeline() {}, admitted() {}, stop() { throw new Error('unused') },
    })
    const workbench = createWorkbench({
      db, sessionId: primary, epoch, attachments, attachmentsEnabled: true,
      desktopEnabled: false, desktopAutomationEnabled: false, vaultStatus: () => 'unconfigured', events,
      primary: { workerSlots: 1, routerEnabled: false, config: () => readSessionConfig(db) } as unknown as Parameters<typeof createWorkbench>[0]['primary'],
    })
    const handler = createRestHandler({
      auth: { authenticate: () => ({ id: 'owner', kind: 'token', role: 'owner' }) },
      authorizeVaultOps: () => false, interactiveEnabled: true, taskThreads, workbench,
    } as unknown as Parameters<typeof createRestHandler>[0])

    async function getJson(path: string) {
      const { PassThrough } = await import('node:stream')
      const req = new PassThrough() as unknown as import('node:http').IncomingMessage
      req.method = 'GET'
      req.url = path
      req.headers = { authorization: 'Bearer token' }
      const chunks: Buffer[] = []
      let status = 0
      let resolveDone!: () => void
      const done = new Promise<void>((r) => { resolveDone = r })
      const res = {
        destroyed: false, setHeader() {}, writeHead(code: number) { status = code },
        end(chunk?: unknown) { if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); resolveDone() },
      } as unknown as import('node:http').ServerResponse
      handler(req, res)
      ;(req as unknown as import('node:stream').PassThrough).end()
      await done
      return { status, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
    }

    const b1 = await getJson('/api/primary/bootstrap?taskThreads=1')
    expect(b1.status).toBe(200)
    const b1Pending = b1.json.taskThreads.find((t: { sessionId: string }) => t.sessionId === pending2.taskThread.sessionId)
    expect(b1Pending.status).toBe('idle')
    expect(b1Pending).not.toHaveProperty('launchState')
    expect(b1Pending).not.toHaveProperty('config')

    const b2 = await getJson('/api/primary/bootstrap?taskThreads=2')
    expect(b2.status).toBe(200)
    const b2Pending = b2.json.taskThreads.find((t: { sessionId: string }) => t.sessionId === pending2.taskThread.sessionId)
    expect(b2Pending).toMatchObject({
      status: 'pending_start', launchState: 'pending', config: { routingMode: 'auto', model: null, thoughtLevel: null },
    })

    const m1 = await getJson('/api/primary/messages?taskThreads=1&after_seq=0')
    expect(m1.status).toBe(200)
    const m1Anchor = m1.json.messages.find((m: { id: string }) => m.id === pending2.anchor.id)
    expect(m1Anchor.taskThread.status).toBe('idle')
    expect(m1Anchor.taskThread).not.toHaveProperty('launchState')
    expect(m1Anchor.taskThread).not.toHaveProperty('config')

    const m2 = await getJson('/api/primary/messages?taskThreads=2&after_seq=0')
    expect(m2.status).toBe(200)
    const m2Anchor = m2.json.messages.find((m: { id: string }) => m.id === pending2.anchor.id)
    expect(m2Anchor.taskThread).toMatchObject({
      status: 'pending_start', launchState: 'pending', config: { routingMode: 'auto', model: null, thoughtLevel: null },
    })

    const t1List = await getJson('/api/task-threads?taskThreads=1')
    expect(t1List.status).toBe(200)
    const t1Pending = t1List.json.taskThreads.find((t: { sessionId: string }) => t.sessionId === pending2.taskThread.sessionId)
    expect(t1Pending.status).toBe('idle')
    expect(t1Pending).not.toHaveProperty('launchState')
    expect(t1Pending).not.toHaveProperty('config')

    // Unversioned /api/task-threads and child bootstrap project v1 for older clients; taskThreads=1&taskThreadsV2=1 yields v2
    const unversionedList = await getJson('/api/task-threads')
    expect(unversionedList.status).toBe(200)
    const unversionedPending = unversionedList.json.taskThreads.find((t: { sessionId: string }) => t.sessionId === pending2.taskThread.sessionId)
    expect(unversionedPending.status).toBe('idle')
    expect(unversionedPending).not.toHaveProperty('launchState')
    const unversionedChild = await getJson(`/api/task-threads/${pending2.taskThread.sessionId}/bootstrap`)
    expect(unversionedChild.status).toBe(200)
    expect(unversionedChild.json.taskThread).not.toHaveProperty('launchState')
    const dualBootstrap = await getJson('/api/primary/bootstrap?taskThreads=1&taskThreadsV2=1')
    expect(dualBootstrap.status).toBe(200)
    expect(dualBootstrap.json.taskThreads.find((t: { sessionId: string }) => t.sessionId === pending2.taskThread.sessionId)).toMatchObject({
      status: 'pending_start', launchState: 'pending',
    })

    // Single parent-message attachment is inherited when starting a Router-created pending thread
    const singleFile = await attachments.upload('proof.txt', Buffer.from('PARENT_PROOF_SECRET_99'), 'text/plain')
    const singleMsg = admitPrimaryMessage(db, primary, { localId: 'single-parent', text: 'Check proof', attachmentIds: [singleFile.id] }, {
      now: now + 1020, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    if (singleMsg.result !== 'created') throw new Error('expected singleMsg')
    const singlePending = transaction(db, () => createTaskThreadInTransaction(db, primary, {
      localId: 'single-thread', title: 'Inspect proof', fromMessageId: singleMsg.message.id,
    }, { now: now + 1021, runEpoch: epoch, maxPromptBytes, deferStart: true }, { key: 'router:single-proof', brief: 'Inspect proof.txt' }))
    if (singlePending.result !== 'created') throw new Error('expected singlePending')
    const singleStarted = startTaskThreadInTransaction(db, primary, singlePending.taskThread.sessionId, {}, {
      now: now + 1022, runEpoch: epoch, desktopEnabled: false, maxPromptBytes,
    })
    if (singleStarted.result !== 'started') throw new Error('expected singleStarted')
    const singleCtx = readTaskContext(db, singleStarted.turn)
    expect(singleCtx.inheritedAttachmentIds).toEqual([singleFile.id])
    const singleBlocks = await workerPrompt(
      db, dir, attachments, singleStarted.turn, readTurnInput(db, singleStarted.turn.id), undefined,
      false, false, false, undefined, singleCtx,
    )
    expect(singleBlocks.some((b) => b.type === 'text' && b.text.includes('PARENT_PROOF_SECRET_99'))).toBe(true)

    // M6: saveModelCapability returns true only on insert or actual field changes, and triggers onCapabilityChanged
    const cap = { modelId: 'model-a', thoughtOptions: null, multimodal: false, desktop: false }
    expect(saveModelCapability(db, '1.0', cap)).toBe(true)
    expect(saveModelCapability(db, '1.0', cap)).toBe(false)
    expect(saveModelCapability(db, '1.0', { ...cap, multimodal: true })).toBe(true)
    const onCapChanged = vi.fn()
    const routing = createWorkerModelRouting(db, new AdaptiveModelRouter(db), attachOnly.turn, {
      routingMode: 'auto', pinnedModel: null, pinnedThoughtLevel: null,
    }, { complexityScore: 0, multimodal: false, desktop: false }, 1, undefined, { onCapabilityChanged: onCapChanged })
    routing.onNegotiated({
      model: 'model-a', thoughtLevel: null, modelConfig: null, thoughtLevelConfig: null, providerVersion: '1.0',
      multimodal: true, desktop: false,
    })
    expect(onCapChanged).not.toHaveBeenCalled()
    routing.onNegotiated({
      model: 'model-a', thoughtLevel: null, modelConfig: null,
      thoughtLevelConfig: { configId: 'effort', currentValue: 'low', options: [{ value: 'low', name: 'Low' }] },
      providerVersion: '1.0', multimodal: true, desktop: false,
    })
    expect(onCapChanged).toHaveBeenCalledTimes(1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('steering an active /compact turn queues a message-kind successor and executes the replacement instruction instead of compacting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-steer-compact-'))
  try {
    using db = openDatabase(join(dir, 'db.sqlite'))
    const primary = initializePrimary(db, now)
    const epoch = randomUUID()
    const events = createGatewayEvents()
    const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), new AbortController().signal, 60_000, () => {})
    const attachments = createAttachmentStore(db, dir)
    try {
      const created = transaction(db, () => createTaskThreadInTransaction(db, primary, {
        localId: 'sc-1', title: 'Steer compact', text: 'Initial task',
      }, { now, runEpoch: epoch, maxPromptBytes }, { key: 'client:sc-1' }))
      if (created.result !== 'created') throw new Error('expected created')
      const threadId = created.taskThread.sessionId
      const t1 = claimTask(db, primary, 'worker', epoch, now + 1)!
      completeTask(db, t1, 'completed', now + 2, null, { text: 'Initial answer.', attachments: [] })

      const compactReq = admitTaskThreadCompact(db, primary, threadId, { localId: 'sc-compact', instructions: 'Keep API surface' }, {
        now: now + 3, runEpoch: epoch,
      })
      if (compactReq.result !== 'created') throw new Error('expected compact')
      const compactTask = claimTask(db, primary, 'worker', epoch, now + 4)!
      expect(readTurnInput(db, compactTask.id).operationKind).toBe('compact')

      const cancelling = beginCancellation(db, threadId, compactTask.id, compactTask.generation, now + 5, 'Implement feature X instead')!
      const settled = settleCancellation(db, cancelling.task, now + 6, epoch, true)!
      const successor = settled.successor!
      expect(successor).toBeDefined()
      expect(successor.generation).toBe(compactTask.generation + 1)
      expect(readTurnInput(db, successor.id)).toMatchObject({
        operationKind: 'message',
        instruction: 'Implement feature X instead',
      })

      const executed: Array<{ text: string; blocksText: string }> = []
      const worker = createPrimaryWorker({
        db, events, permissions, workspace: dir, fake: false, desktopAutomationEnabled: false,
        attachments, modelRouter: new AdaptiveModelRouter(db),
        memoryChannel: {
          available: () => true,
          async infer() { throw new Error('steered successor must not run cold compaction') },
        } as unknown as NonNullable<Parameters<typeof createPrimaryWorker>[0]['memoryChannel']>,
        executor: {
          async execute(turn) {
            const blocksText = (turn.blocks ?? []).map((b) => (b.type === 'text' ? b.text : '')).join('\n')
            executed.push({ text: turn.text, blocksText })
            await turn.onUpdate({ type: 'agent_message_chunk', sessionId: turn.sessionId, text: 'Feature X implemented.' })
            return 'completed'
          },
          async close() {},
        },
      })

      const runningSuccessor = claimTask(db, primary, 'worker', epoch, now + 7)!
      expect(runningSuccessor.id).toBe(successor.id)
      const outcome = await worker.execute(runningSuccessor, new AbortController().signal, { drained: true })
      expect(outcome.status).toBe('completed')
      expect(outcome.compactNotice).toBeUndefined()
      expect(executed).toHaveLength(1)
      expect(executed[0]?.text).toBe('Implement feature X instead')
      expect(executed[0]?.blocksText).toContain('Implement feature X instead')
      const completed = completeTask(db, runningSuccessor, 'completed', now + 8, null, outcome.reply)
      expect(completed?.message).toMatchObject({ role: 'assistant', kind: 'worker_result', text: 'Feature X implemented.' })

      // Append-only queue on a /compact turn also switches operationKind to 'message' and uses queued instruction instead of compact prompt
      const compactReq2 = admitTaskThreadCompact(db, primary, threadId, { localId: 'sc-compact-2', instructions: 'Compact only' }, {
        now: now + 9, runEpoch: epoch,
      })
      if (compactReq2.result !== 'created') throw new Error('expected compact 2')
      const compactTask2 = claimTask(db, primary, 'worker', epoch, now + 10)!
      const appendCancel = transaction(db, () => cancelTaskInTransaction(db, threadId, compactTask2.id, compactTask2.generation, now + 11, {
        instruction: 'Also verify README links', kind: 'append',
      }))!
      const appendSettled = settleCancellation(db, appendCancel.task, now + 12, epoch, true)!
      const appendSuccessor = appendSettled.successor!
      expect(readTurnInput(db, appendSuccessor.id)).toMatchObject({
        operationKind: 'message',
        instruction: 'Also verify README links',
      })
      const runningAppendSuccessor = claimTask(db, primary, 'worker', epoch, now + 13)!
      const appendOutcome = await worker.execute(runningAppendSuccessor, new AbortController().signal, { drained: true })
      expect(appendOutcome.status).toBe('completed')
      expect(executed).toHaveLength(2)
      expect(executed[1]?.text).toBe('Also verify README links')
      expect(executed[1]?.blocksText).toContain('Also verify README links')
      expect(executed[1]?.blocksText).not.toContain('Compact only')
    } finally {
      permissions.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('cold /compact re-checks memory privacy revision before each chunk and aborts before chunk 2 without invoking infer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-compact-multichunk-privacy-'))
  try {
    using db = openDatabase(join(dir, 'db.sqlite'))
    const primary = initializePrimary(db, now)
    const epoch = randomUUID()
    const events = createGatewayEvents()
    const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), new AbortController().signal, 60_000, () => {})
    const attachments = createAttachmentStore(db, dir)
    try {
      importLegacyMemory(db, [{ key: 'user', content: 'Sensitive memory to forget during chunk 1', revision: 1, updatedAtMs: now }], 1)
      const [item] = readMemory(db).items
      const created = transaction(db, () => createTaskThreadInTransaction(db, primary, {
        localId: 'mc-1', title: 'Multi-chunk race', text: 'First big message: ' + 'B'.repeat(28 * 1024),
      }, { now, runEpoch: epoch, maxPromptBytes }, { key: 'client:mc-1' }))
      if (created.result !== 'created') throw new Error('expected created')
      const threadId = created.taskThread.sessionId
      const t1 = claimTask(db, primary, 'worker', epoch, now + 1)!
      completeTask(db, t1, 'completed', now + 2, null, { text: 'Second big reply: ' + 'C'.repeat(18 * 1024), attachments: [] })

      const compactReq = admitTaskThreadCompact(db, primary, threadId, { localId: 'mc-compact' }, { now: now + 3, runEpoch: epoch })
      if (compactReq.result !== 'created') throw new Error('expected compact')
      const compactTask = claimTask(db, primary, 'worker', epoch, now + 4)!

      let inferCalls = 0
      const worker = createPrimaryWorker({
        db, events, permissions, workspace: dir, fake: false, desktopAutomationEnabled: false,
        attachments, modelRouter: new AdaptiveModelRouter(db),
        memoryChannel: {
          available: () => true,
          async infer() {
            inferCalls++
            if (inferCalls === 1) {
              forgetMemoryItem(db, item!.id, now + 5)
            }
            return `Chunk ${inferCalls} summary with sensitive memory`
          },
        } as unknown as NonNullable<Parameters<typeof createPrimaryWorker>[0]['memoryChannel']>,
        executor: { async execute() { throw new Error('unused') }, async close() {} },
      })
      const outcome = await worker.execute(compactTask, new AbortController().signal, { drained: true })
      expect(outcome).toEqual({
        status: 'completed',
        compactNotice: '当前会话缓存已重置，下次对话将自动以精简上下文启动',
      })
      expect(inferCalls).toBe(1)
      expect(db.prepare('SELECT count(*) AS n FROM task_thread_compactions WHERE session_id = ?').get(threadId)?.n).toBe(0)
      expect(readValidTaskThreadCompaction(db, threadId)).toBeUndefined()
    } finally {
      permissions.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('preserves unresolved dispatched_unknown operation warnings in workerCapsule across cold compaction and omits them once reconciled', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-compact-unknown-ops-'))
  try {
    using db = openDatabase(join(dir, 'db.sqlite'))
    const primary = initializePrimary(db, now)
    const epoch = randomUUID()
    const events = createGatewayEvents()
    const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), new AbortController().signal, 60_000, () => {})
    const attachments = createAttachmentStore(db, dir)
    try {
      const created = transaction(db, () => createTaskThreadInTransaction(db, primary, {
        localId: 'uo-1', title: 'External write warning', text: 'Create remote invoice #42',
      }, { now, runEpoch: epoch, maxPromptBytes }, { key: 'client:uo-1' }))
      if (created.result !== 'created') throw new Error('expected created')
      const threadId = created.taskThread.sessionId
      const t1 = claimTask(db, primary, 'worker', epoch, now + 1)!
      const receipt = recordOperation(db, t1, 'tool-invoice-42', 'POST /invoices #42', 'dispatched_unknown', now + 2)
      expect(receipt).toBeDefined()
      completeTask(db, t1, 'completed', now + 3, '有 1 项已发起的工具操作结果待核对。请先在操作目标处确认实际结果，再决定是否重做。', {
        text: '已尝试创建账单 #42，外部结果待核对。', attachments: [],
      })

      const compactReq = admitTaskThreadCompact(db, primary, threadId, { localId: 'uo-compact' }, { now: now + 4, runEpoch: epoch })
      if (compactReq.result !== 'created') throw new Error('expected compact')
      const compactTask = claimTask(db, primary, 'worker', epoch, now + 5)!
      const worker = createPrimaryWorker({
        db, events, permissions, workspace: dir, fake: false, desktopAutomationEnabled: false,
        attachments, modelRouter: new AdaptiveModelRouter(db),
        memoryChannel: {
          available: () => true,
          async infer() { return '精简摘要：已尝试处理账单 #42。' },
        } as unknown as NonNullable<Parameters<typeof createPrimaryWorker>[0]['memoryChannel']>,
        executor: { async execute() { throw new Error('unused') }, async close() {} },
      })
      const compactOutcome = await worker.execute(compactTask, new AbortController().signal, { drained: true })
      expect(compactOutcome.status).toBe('completed')
      expect(compactOutcome.compactNotice).toBe('已完成上下文压缩，后续对话将基于精简上下文继续')
      completeTask(db, compactTask, 'completed', now + 6, null, undefined, false, compactOutcome.compactNotice)

      const nextMsg = admitTaskThreadMessage(db, threadId, { localId: 'uo-next', text: 'Continue checking order status' }, {
        now: now + 7, runEpoch: epoch, maxPromptBytes,
      })
      if (nextMsg.result !== 'created') throw new Error('expected nextMsg')
      const t2 = claimTask(db, primary, 'worker', epoch, now + 8)!
      const chainId = String(db.prepare('SELECT chain_id FROM task_chain_turns WHERE turn_id = ?').get(t2.id)?.chain_id)

      // 1) Compacted branch (!freshAfterCompaction) keeps unresolvedExternalOperations
      const compactedCapsule = JSON.parse(workerCapsule(db, chainId, t2, true)!) as Record<string, unknown>
      expect(compactedCapsule.compactSummary).toBe('精简摘要：已尝试处理账单 #42。')
      expect(compactedCapsule.unresolvedExternalOperationsWarning).toEqual(expect.stringContaining('dispatched_unknown'))
      expect(compactedCapsule.unresolvedExternalOperations).toEqual([
        expect.objectContaining({
          id: receipt!.id,
          turnId: t1.id,
          toolCallId: 'tool-invoice-42',
          targetSummary: 'POST /invoices #42',
          status: 'dispatched_unknown',
        }),
      ])

      // 2) coldWorkerCapsule (used when !chainId) also keeps unresolvedExternalOperations
      const coldCapsule = JSON.parse(coldWorkerCapsule(db, t2, readValidTaskThreadCompaction(db, threadId, t2.inputWatermarkSeq))!) as Record<string, unknown>
      expect(coldCapsule.compactSummary).toBe('精简摘要：已尝试处理账单 #42。')
      expect(coldCapsule.unresolvedExternalOperations).toHaveLength(1)

      // 3) Even when includeHandoff = false and !compaction, unresolvedExternalOperations is still emitted
      const noHandoffCapsule = JSON.parse(workerCapsule(db, chainId, t2, false)!) as Record<string, unknown>
      expect(noHandoffCapsule.compactSummary).toBeUndefined()
      expect(noHandoffCapsule.unresolvedExternalOperations).toHaveLength(1)

      // 4) Once reconciled (status updated away from dispatched_unknown), unresolvedExternalOperations is omitted
      recordOperation(db, t1, 'tool-invoice-42', null, 'succeeded', now + 9)
      const reconciledCapsule = JSON.parse(workerCapsule(db, chainId, t2, true)!) as Record<string, unknown>
      expect(reconciledCapsule.compactSummary).toBe('精简摘要：已尝试处理账单 #42。')
      expect(reconciledCapsule).not.toHaveProperty('unresolvedExternalOperations')
      expect(reconciledCapsule).not.toHaveProperty('unresolvedExternalOperationsWarning')
      const reconciledCold = JSON.parse(coldWorkerCapsule(db, t2, readValidTaskThreadCompaction(db, threadId, t2.inputWatermarkSeq))!) as Record<string, unknown>
      expect(reconciledCold).not.toHaveProperty('unresolvedExternalOperations')
    } finally {
      permissions.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('preserves compatible thoughtLevel across pinned model switches and clears incompatible ones', () => {
  using db = openDatabase(':memory:')
  initializePrimary(db, now)
  saveSessionConfig(db, {
    routingMode: 'auto', model: null, thoughtLevel: null, providerVersion: '1.0',
    modelConfig: {
      configId: 'model', currentValue: 'model-a',
      options: [
        { value: 'model-a', name: 'Model A' },
        { value: 'model-b', name: 'Model B' },
        { value: 'model-c', name: 'Model C' },
      ],
    },
    thoughtLevelConfig: {
      configId: 'effort', currentValue: 'medium',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra High' },
      ],
    },
  })
  saveModelCapability(db, '1.0', {
    modelId: 'model-a',
    thoughtOptions: {
      configId: 'effort', currentValue: 'medium',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra High' },
      ],
    },
  })
  saveModelCapability(db, '1.0', {
    modelId: 'model-b',
    thoughtOptions: {
      configId: 'effort', currentValue: 'medium',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  })
  saveModelCapability(db, '1.0', { modelId: 'model-c', thoughtOptions: null })

  // Switching from model-a (pinned high) to model-b (supports high) preserves thoughtLevel
  expect(resolveThreadModelConfig(
    db,
    { routingMode: 'pinned', model: 'model-a', thoughtLevel: 'high' },
    { model: 'model-b' },
  )).toEqual({
    result: 'ok',
    config: { routingMode: 'pinned', model: 'model-b', thoughtLevel: 'high' },
  })

  // Switching from model-a (pinned xhigh) to model-b (no xhigh) clears thoughtLevel to null
  expect(resolveThreadModelConfig(
    db,
    { routingMode: 'pinned', model: 'model-a', thoughtLevel: 'xhigh' },
    { model: 'model-b' },
  )).toEqual({
    result: 'ok',
    config: { routingMode: 'pinned', model: 'model-b', thoughtLevel: null },
  })

  // Switching from model-b (pinned medium) to model-c (thoughtOptions: null) clears thoughtLevel to null
  expect(resolveThreadModelConfig(
    db,
    { routingMode: 'pinned', model: 'model-b', thoughtLevel: 'medium' },
    { model: 'model-c' },
  )).toEqual({
    result: 'ok',
    config: { routingMode: 'pinned', model: 'model-c', thoughtLevel: null },
  })
})
