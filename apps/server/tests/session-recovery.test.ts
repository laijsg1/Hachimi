import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PrimaryMessageRequest } from '@hachimi/protocol'
import { expect, it } from 'vitest'
import { openDatabase } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask, completeTask } from '../src/db/primary-tasks.ts'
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
