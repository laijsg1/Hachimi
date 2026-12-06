import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PrimaryMessageRequest } from '@hachimi/protocol'
import { expect, it } from 'vitest'
import { openDatabase } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask, completeTask } from '../src/db/primary-tasks.ts'
import { beginCancellation, settleCancellation } from '../src/db/steering.ts'
import { claimWorkerBinding, recordWorkerQuiescence, startWorkerDelivery } from '../src/db/session-bindings.ts'
import { requeueUntouchedWorker } from '../src/db/session-recovery.ts'
import { taskChainId } from '../src/db/task-chains.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { AdaptiveModelRouter } from '../src/services/adaptive-model-router.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { gatewayOptions } from '../src/services/gateway-options.ts'
import { gatewaySessionCache } from '../src/services/gateway-session-cache.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryWorker } from '../src/services/primary-worker.ts'
import { createWorkerModelRouting } from '../src/services/worker-model-routing.ts'
import { prepareWorkerAttempt } from '../src/services/worker-attempt-environment.ts'
import { prepareWorkerContinuation, workerBindingMismatch } from '../src/services/worker-continuation.ts'
import { reconcileWorkerSessionsOnStartup } from '../src/services/worker-restart-recovery.ts'

// ReadyBindingHasSettledDelivery projects the most recent *sent* delivery.
// A crash between admission and prompt may leave a later abandoned row.
function expectReadyDelivery(db: ReturnType<typeof openDatabase>, homeScope: string) {
  const latest = db.prepare(`
    SELECT d.state, t.execution_status AS outcome, json_extract(d.target_json,'$.setupPath') AS path
    FROM session_deliveries d JOIN turns t ON t.id=d.turn_id AND t.generation=d.generation
    WHERE d.home_scope=? AND d.state<>'abandoned' ORDER BY d.rowid DESC LIMIT 1
  `).get(homeScope)
  expect(latest?.state).toBe('committed')
  expect(latest?.outcome === 'completed' || (latest?.outcome === 'cancelled' && latest?.path === 'resume')).toBe(true)
}

it('R14: requeueUntouchedWorker clears report_scope so a requeued worker resumes its healthy binding without report_scope conflict', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hachimi-r14-recovery-'))
  try {
    const dbPath = join(dir, 'test.sqlite')
    using db = openDatabase(dbPath)
    const epoch1 = randomUUID()
    const epoch2 = randomUUID()
    const now = Date.now()
    const sessionId = initializePrimary(db, now)

    const sessionCache = await gatewaySessionCache(db, dir, {
      ...gatewayOptions({ HACHIMI_DATABASE: dbPath, HACHIMI_AUTH_TOKEN: 'tok' }),
      dataDir: dir,
      launch: { executable: 'agy', args: [], cwd: dir, fakeAgy: { scenarioPath: 's', dumpPath: 'd', gateDir: dir } },
    })
    const ident = await sessionCache.identity('local')

    const admit = (text: string) => {
      const req: PrimaryMessageRequest = { localId: randomUUID(), text }
      const res = admitPrimaryMessage(db, sessionId, req, {
        now, runEpoch: epoch1, deterministic: true, desktop: false, maxPromptBytes,
      })
      if (res.result !== 'created') throw new Error('admit failed')
      return res
    }

    // 1. Gen 1 establishes a healthy ready binding on the chain using real prepareWorkerContinuation env.
    admit('Initial work on chain')
    const w1 = claimTask(db, sessionId, 'worker', epoch1, now + 1)!
    const chainId = taskChainId(db, w1.id)!
    const events = createGatewayEvents()
    const ac1 = new AbortController()
    const permissions1 = createPermissionCoordinator(db, epoch1, events, createGatewayGates(), ac1.signal, 60_000, () => {})
    const attachments = createAttachmentStore(db, dir)
    const executor = {
      sessionCacheBackend: 'local' as const,
      async execute() { return 'completed' as const },
      async close() {},
    }
    const routingContext = { complexityScore: 0.2, multimodal: false, desktop: false }
    let homeScope = ''
    let baseEnv!: {
      account: string; credential: string; backend: string; cwd: string; project: string | null
      profile: string; mcp: string; digest: string
    }
    try {
      const ctx1 = {
        db, events, permissions: permissions1, workspace: dir, fake: true, desktopAutomationEnabled: false,
        attachments, sessionCache, modelRouter: new AdaptiveModelRouter(db), executor,
      }
      const env1 = await prepareWorkerAttempt(ctx1, w1, ac1.signal, 1)
      if ('error' in env1) throw new Error(env1.error)
      const routing1 = createWorkerModelRouting(db, ctx1.modelRouter, w1, env1.input.routing, routingContext, 1)
      const prep1 = await prepareWorkerContinuation({
        db, cache: sessionCache, task: w1, attempt: 1, environment: env1, routing: routing1,
        routingContext, mcpServers: [], signal: ac1.signal, workspace: dir,
        revoke() {}, delta: async () => [], seed: async () => [], deltaText: 'Initial work on chain',
      })
      const act1 = await sessionCache.local.activate(prep1.continuation.activation, true)
      homeScope = prep1.continuation.activation.homeScope
      mkdirSync(join(act1.home, '.fake-agy', 'sessions'), { recursive: true, mode: 0o700 })
      writeFileSync(join(act1.home, '.fake-agy', 'sessions', 'agy-healthy.json'), '{"ok":true}', { mode: 0o600 })
      expect(await act1.finish('agy-healthy')).toBe(true)
      const setup1 = {
        path: 'new' as const, processId: 'p1', processGeneration: 1,
        sessionId: 'agy-healthy', model: 'hydrogen', thought: 'medium', providerVersion: '1.0',
      }
      prep1.continuation.beforePrompt(setup1)
      prep1.continuation.onQuiescent({
        drained: true, sent: true, cached: true, modelCallMs: now + 2, contextTokens: 120,
        setup: setup1,
      })
      completeTask(db, w1, 'completed', now + 3, null, { text: 'done', attachments: [] })
      const row1 = db.prepare('SELECT * FROM session_bindings WHERE home_scope = ?').get(homeScope) as Record<string, unknown>
      baseEnv = {
        account: String(row1.account_id),
        credential: String(row1.credential_fingerprint),
        backend: String(row1.storage_backend),
        cwd: String(row1.cwd),
        project: null,
        profile: String(row1.tool_profile),
        mcp: String(row1.mcp_signature),
        digest: String(row1.environment_digest),
      }
    } finally {
      ac1.abort()
      permissions1.close()
    }

    // 2. A follow-up worker on the same chain claims the binding (setting report_scope = w2.id) and crashes pre-prompt.
    const msg2 = admit('Follow-up work on same chain')
    const w2Seed = claimTask(db, sessionId, 'worker', epoch1, now + 4)!
    // Put w2 onto the existing chain just like follow-up dispatch.
    db.prepare('UPDATE task_chain_turns SET chain_id = ? WHERE turn_id = ?').run(chainId, w2Seed.id)
    const { lease: lease2 } = claimWorkerBinding(db, w2Seed, 1, { ...baseEnv, reportScope: w2Seed.id }, {
      accept: () => undefined, inputDigest: 'in-2',
    })!
    expect(lease2.homeScope).toBe(homeScope)
    expect(db.prepare('SELECT status, report_scope FROM session_bindings WHERE home_scope = ?').get(homeScope))
      .toEqual({ status: 'busy', report_scope: w2Seed.id })

    // 3. Restart reconciliation requeues the untouched worker and clears report_scope = NULL.
    const summary = await reconcileWorkerSessionsOnStartup({
      db, sessionCache, workspace: dir, runEpoch: epoch2, now: now + 10, fake: true,
    })
    expect(summary.requeued).toBe(1)
    expect(summary.keptBindings).toBe(1)
    expect(db.prepare('SELECT status, report_scope, owner_turn_id FROM session_bindings WHERE home_scope = ?').get(homeScope))
      .toEqual({ status: 'ready', report_scope: null, owner_turn_id: null })

    expect(db.prepare('SELECT state FROM session_deliveries WHERE home_scope=? ORDER BY rowid').all(homeScope))
      .toEqual([{ state: 'committed' }, { state: 'abandoned' }])
    expectReadyDelivery(db, homeScope)

    // Direct unit check on workerBindingMismatch with report_scope = null.
    const storedRow = db.prepare('SELECT * FROM session_bindings WHERE home_scope = ?').get(homeScope) as Parameters<typeof workerBindingMismatch>[0]
    expect(workerBindingMismatch(storedRow, { ...baseEnv, reportScope: w2Seed.id }, now + 11, sessionCache.limits, 50, true)).toBeUndefined()

    // 4. Requeued worker is claimed again in epoch2 and reuses the exact same binding & agy_session_id!
    const w2Requeued = claimTask(db, sessionId, 'worker', epoch2, now + 12)!
    expect(w2Requeued.id).toBe(w2Seed.id)
    const ac = new AbortController()
    const permissions = createPermissionCoordinator(db, epoch2, events, createGatewayGates(), ac.signal, 60_000, () => {})
    try {
      const workerCtx = {
        db, events, permissions, workspace: dir, fake: true, desktopAutomationEnabled: false,
        attachments, sessionCache, modelRouter: new AdaptiveModelRouter(db), executor,
      }
      const env = await prepareWorkerAttempt(workerCtx, w2Requeued, ac.signal, 1)
      if ('error' in env) throw new Error(env.error)
      const routing = createWorkerModelRouting(db, workerCtx.modelRouter, w2Requeued, env.input.routing, routingContext, 1)
      const prepared = await prepareWorkerContinuation({
        db, cache: sessionCache, task: w2Requeued, attempt: 1, environment: env, routing,
        routingContext,
        mcpServers: [], signal: ac.signal, workspace: dir,
        revoke() {}, delta: async () => [], seed: async () => [], deltaText: msg2.message.text,
      })
      expect(prepared.continuation.activation.sessionId).toBe('agy-healthy')
      expect(prepared.continuation.activation.homeScope).toBe(homeScope)
      expect(db.prepare('SELECT status, report_scope, agy_session_id FROM session_bindings WHERE home_scope = ?').get(homeScope))
        .toEqual({ status: 'busy', report_scope: w2Seed.id, agy_session_id: 'agy-healthy' })
    } finally {
      ac.abort()
      permissions.close()
    }

    // Also verify requeueUntouchedWorker directly clears report_scope on a fresh untouched turn.
    const msg3 = admit('Third work on same chain')
    const w3 = claimTask(db, sessionId, 'worker', epoch2, now + 15)!
    db.prepare('UPDATE task_chain_turns SET chain_id = ? WHERE turn_id = ?').run(chainId, w3.id)
    db.prepare("UPDATE session_bindings SET status = 'busy', report_scope = ?, owner_turn_id = ?, owner_generation = 1, owner_epoch = ? WHERE home_scope = ?")
      .run(w3.id, w3.id, epoch2, homeScope)
    expect(msg3.message.id).toBeDefined()
    expect(requeueUntouchedWorker(db, w3, randomUUID(), now + 20)).toBe(true)
    expect(db.prepare('SELECT status, report_scope FROM session_bindings WHERE home_scope = ?').get(homeScope))
      .toEqual({ status: 'ready', report_scope: null })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('A4b: preserves ready worker binding when a resumed turn is steered/cancelled mid-inference without usage_update or gen_metadata counts, while refusing to seal an unmeasured cold turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hachimi-a4b-cancel-quiescence-'))
  try {
    const dbPath = join(dir, 'test.sqlite')
    using db = openDatabase(dbPath)
    const epoch = randomUUID()
    const now = Date.now()
    const sessionId = initializePrimary(db, now)
    const sessionCache = await gatewaySessionCache(db, dir, {
      ...gatewayOptions({ HACHIMI_DATABASE: dbPath, HACHIMI_AUTH_TOKEN: 'tok' }),
      dataDir: dir,
      launch: { executable: 'agy', args: [], cwd: dir, fakeAgy: { scenarioPath: 's', dumpPath: 'd', gateDir: dir } },
    })
    const events = createGatewayEvents()
    const attachments = createAttachmentStore(db, dir)
    const executor = {
      sessionCacheBackend: 'local' as const,
      async execute() { return 'completed' as const },
      async close() {},
    }
    const routingContext = { complexityScore: 0.2, multimodal: false, desktop: false }

    const admit = (text: string) => {
      const req: PrimaryMessageRequest = { localId: randomUUID(), text }
      const res = admitPrimaryMessage(db, sessionId, req, {
        now, runEpoch: epoch, deterministic: true, desktop: false, maxPromptBytes,
      })
      if (res.result !== 'created') throw new Error('admit failed')
      return res
    }

    // Negative guard: cold Turn 1 (setup.path === 'new', no previous) with contextTokens: undefined must NOT seal status = 'ready'.
    const coldAc = new AbortController()
    const coldPermissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), coldAc.signal, 60_000, () => {})
    try {
      admit('Cold unmeasured turn')
      const coldTurn = claimTask(db, sessionId, 'worker', epoch, now + 1)!
      const coldCtx = {
        db, events, permissions: coldPermissions, workspace: dir, fake: true, desktopAutomationEnabled: false,
        attachments, sessionCache, modelRouter: new AdaptiveModelRouter(db), executor,
      }
      const coldEnv = await prepareWorkerAttempt(coldCtx, coldTurn, coldAc.signal, 1)
      if ('error' in coldEnv) throw new Error(coldEnv.error)
      const coldRouting = createWorkerModelRouting(db, coldCtx.modelRouter, coldTurn, coldEnv.input.routing, routingContext, 1)
      const coldPrep = await prepareWorkerContinuation({
        db, cache: sessionCache, task: coldTurn, attempt: 1, environment: coldEnv, routing: coldRouting,
        routingContext, mcpServers: [], signal: coldAc.signal, workspace: dir,
        revoke() {}, delta: async () => [], seed: async () => [], deltaText: 'Cold unmeasured turn',
      })
      const coldSetup = {
        path: 'new' as const, processId: 'p-cold', processGeneration: 1,
        sessionId: 'worker-sess-cold', model: 'hydrogen', thought: 'medium', providerVersion: '1.0',
      }
      coldPrep.continuation.beforePrompt(coldSetup)
      coldPrep.continuation.onQuiescent({
        setup: coldSetup,
        sent: true,
        drained: true,
        cached: true,
        modelCallMs: undefined,
        contextTokens: undefined,
        usage: {
          outcome: 'cancelled',
          capture: 'missing',
          expectedCalls: 1,
          basis: 'inclusive',
          acp: { input: null, read: null, output: null, readConflict: false },
          calls: [{
            rowid: 1, callKey: null, evidence: 'gen', model: 'hydrogen',
            inputTotal: null, inputMiss: null, cacheRead: null, output: null, pairStatus: 'unknown',
          }],
        },
      })
      const coldCancel = beginCancellation(db, sessionId, coldTurn.id, coldTurn.generation, now + 2)!
      settleCancellation(db, coldCancel.task, now + 3, epoch, true)
      expect(db.prepare('SELECT status, last_process_id FROM session_bindings WHERE home_scope = ?')
        .get(coldPrep.continuation.activation.homeScope)).toEqual({ status: 'invalid', last_process_id: null })
    } finally {
      coldAc.abort()
      coldPermissions.close()
    }

    // Positive path:
    // 1. Turn 1 seals worker-sess-1 (status = 'ready', estimated_context_tokens = N).
    const initialTokens = 1500
    const ac = new AbortController()
    const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), ac.signal, 60_000, () => {})
    try {
      const workerCtx = {
        db, events, permissions, workspace: dir, fake: true, desktopAutomationEnabled: false,
        attachments, sessionCache, modelRouter: new AdaptiveModelRouter(db), executor,
      }
      admit('Turn 1 initial work')
      const t1 = claimTask(db, sessionId, 'worker', epoch, now + 10)!
      const chainId = taskChainId(db, t1.id)!
      const env1 = await prepareWorkerAttempt(workerCtx, t1, ac.signal, 1)
      if ('error' in env1) throw new Error(env1.error)
      const routing1 = createWorkerModelRouting(db, workerCtx.modelRouter, t1, env1.input.routing, routingContext, 1)
      const prep1 = await prepareWorkerContinuation({
        db, cache: sessionCache, task: t1, attempt: 1, environment: env1, routing: routing1,
        routingContext, mcpServers: [], signal: ac.signal, workspace: dir,
        revoke() {}, delta: async () => [], seed: async () => [], deltaText: 'Turn 1 initial work',
      })
      const homeScope = prep1.continuation.activation.homeScope
      const setup1 = {
        path: 'new' as const, processId: 'p1', processGeneration: 1,
        sessionId: 'worker-sess-1', model: 'hydrogen', thought: 'medium', providerVersion: '1.0',
      }
      prep1.continuation.beforePrompt(setup1)
      prep1.continuation.onQuiescent({
        setup: setup1, sent: true, drained: true, cached: true, modelCallMs: now + 11, contextTokens: initialTokens,
      })
      completeTask(db, t1, 'completed', now + 12, null, { text: 'Turn 1 done', attachments: [] })
      expect(db.prepare('SELECT status, agy_session_id, estimated_context_tokens FROM session_bindings WHERE home_scope = ?').get(homeScope))
        .toEqual({ status: 'ready', agy_session_id: 'worker-sess-1', estimated_context_tokens: initialTokens })

      // 2. Turn 2 resumes worker-sess-1, gets steered mid-inference without usage_update or gen_metadata counts.
      const turn2Text = 'Turn 2 follow-up on same chain'
      admit(turn2Text)
      const t2 = claimTask(db, sessionId, 'worker', epoch, now + 20)!
      db.prepare('UPDATE task_chain_turns SET chain_id = ? WHERE turn_id = ?').run(chainId, t2.id)
      const env2 = await prepareWorkerAttempt(workerCtx, t2, ac.signal, 1)
      if ('error' in env2) throw new Error(env2.error)
      const routing2 = createWorkerModelRouting(db, workerCtx.modelRouter, t2, env2.input.routing, routingContext, 1)
      const prep2 = await prepareWorkerContinuation({
        db, cache: sessionCache, task: t2, attempt: 1, environment: env2, routing: routing2,
        routingContext, mcpServers: [], signal: ac.signal, workspace: dir,
        revoke() {}, delta: async () => [], seed: async () => [], deltaText: turn2Text,
      })
      expect(prep2.continuation.activation.sessionId).toBe('worker-sess-1')

      const setup2 = {
        path: 'resume' as const, processId: 'p2', processGeneration: 2,
        sessionId: 'worker-sess-1', model: 'hydrogen', thought: 'medium', providerVersion: '1.0',
      }
      prep2.continuation.beforePrompt(setup2)
      const cancelling = beginCancellation(db, sessionId, t2.id, t2.generation, now + 21, 'Steer to gen 2')!
      prep2.continuation.onQuiescent({
        setup: setup2,
        sent: true,
        drained: true,
        cached: true,
        modelCallMs: undefined,
        contextTokens: undefined,
        usage: {
          outcome: 'cancelled',
          capture: 'missing',
          expectedCalls: 1,
          basis: 'inclusive',
          acp: { input: null, read: null, output: null, readConflict: false },
          calls: [{
            rowid: 1, callKey: null, evidence: 'gen', model: 'hydrogen',
            inputTotal: null, inputMiss: null, cacheRead: null, output: null, pairStatus: 'unknown',
          }],
        },
      })
      const settled = settleCancellation(db, cancelling.task, now + 22, epoch, prep2.outcome().drained)!
      expect(settled.successor).toBeDefined()

      const expectedTokens = initialTokens + Buffer.byteLength(turn2Text)
      expect(db.prepare('SELECT status, agy_session_id, estimated_context_tokens FROM session_bindings WHERE home_scope = ?').get(homeScope))
        .toEqual({ status: 'ready', agy_session_id: 'worker-sess-1', estimated_context_tokens: expectedTokens })

      expectReadyDelivery(db, homeScope)

      // 3. Turn 3 (steered gen 2) re-claims the SAME worker-sess-1.
      const t3 = claimTask(db, sessionId, 'worker', epoch, now + 30)!
      expect(t3.id).toBe(settled.successor!.id)
      const env3 = await prepareWorkerAttempt(workerCtx, t3, ac.signal, 1)
      if ('error' in env3) throw new Error(env3.error)
      const routing3 = createWorkerModelRouting(db, workerCtx.modelRouter, t3, env3.input.routing, routingContext, 1)
      const prep3 = await prepareWorkerContinuation({
        db, cache: sessionCache, task: t3, attempt: 1, environment: env3, routing: routing3,
        routingContext, mcpServers: [], signal: ac.signal, workspace: dir,
        revoke() {}, delta: async () => [], seed: async () => [], deltaText: 'Steer to gen 2',
      })
      expect(prep3.continuation.activation.sessionId).toBe('worker-sess-1')
      expect(prep3.continuation.activation.homeScope).toBe(homeScope)
    } finally {
      ac.abort()
      permissions.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
