import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectTurnV1 } from '@hachimi/protocol'
import type { PrimaryMessageRequest, TurnV2 } from '@hachimi/protocol'
import { expect, it } from 'vitest'
import { createSessionCache, prepareSessionCacheRoot } from '../src/acp/session-cache-home.ts'
import { saveBrokerAccount } from '../src/db/broker.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask, completeTask, findTask, insertTask, readTurnInput } from '../src/db/primary-tasks.ts'
import { createPermissionWithOutbox, resolvePermissionAtomic } from '../src/db/permissions.ts'
import { startRouterBatchPrompt } from '../src/db/router-batches.ts'
import { readRouterDecision } from '../src/db/router-decisions.ts'
import { claimWorkerBinding, recordWorkerQuiescence, startWorkerDelivery } from '../src/db/session-bindings.ts'
import { settleCancellation } from '../src/db/steering.ts'
import { beginCancellation, recordOperation } from '../src/db/steering.ts'
import { taskChainId } from '../src/db/task-chains.ts'
import { createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { checkHandbackEligibility, commitWorkerHandback, handbackEnabled, readRouterHandback } from '../src/db/worker-handbacks.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { insertTimelineMessage } from '../src/db/sessions.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { createMcpBroker } from '../src/services/mcp-broker.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createRouterChannel } from '../src/services/router-channel.ts'
import { createRouterContinuation } from '../src/services/router-continuation.ts'
import { routerToolDeclarations } from '../src/services/router-coord-server.ts'
import { routerDigest, routerPrivacy } from '../src/services/router-projection.ts'
import { createTurnProgress } from '../src/services/turn-progress.ts'
import { mountWorkerTools } from '../src/services/worker-tools.ts'
import { preserveWorkerCacheOnShutdown, reconcileWorkerSessionsOnStartup } from '../src/services/worker-restart-recovery.ts'
import { gatewaySessionCache } from '../src/services/gateway-session-cache.ts'
import { gatewayOptions } from '../src/services/gateway-options.ts'

function setupDb(db: ReturnType<typeof openDatabase>, runEpoch = randomUUID()) {
  const sessionId = initializePrimary(db, 100)
  let seq = 0
  const admit = (text: string, opts?: { deterministic?: boolean; replyToMessageId?: string }) => {
    const req: PrimaryMessageRequest = { localId: 'loc-' + (++seq), text, replyToMessageId: opts?.replyToMessageId }
    const res = admitPrimaryMessage(db, sessionId, req, {
      now: 1000 + seq, runEpoch, deterministic: opts?.deterministic ?? false, desktop: false, maxPromptBytes,
    })
    if (res.result !== 'created') throw new Error('admit failed')
    return res
  }
  const claim = (lane: 'router' | 'worker', now = 3000) => {
    const task = claimTask(db, sessionId, lane, runEpoch, now)
    if (!task) throw new Error('expected task on ' + lane)
    return task
  }
  return { sessionId, admit, claim, runEpoch }
}

async function mcpPost(url: string, bearer: string, method: string, params?: unknown, id: string | number = 1) {
  return fetch(url, {
    method: 'POST',
    headers: { authorization: bearer, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
}

async function initMcp(url: string, bearer: string) {
  const init = await mcpPost(url, bearer, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }, 'init')
  expect(init.status).toBe(200)
  const note = await fetch(url, {
    method: 'POST',
    headers: { authorization: bearer, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  })
  expect(note.status).toBe(202)
}

it('N: enforces handback_to_router eligibility, 48KB exemption, side-effect guards, and revokes other grants on acceptance', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'handback-unit-'))
  try {
    using db = openDatabase(':memory:')
    const runEpoch = randomUUID()
    const h = setupDb(db, runEpoch)
    const events = createGatewayEvents()
    const ac = new AbortController()
    const permissions = createPermissionCoordinator(db, runEpoch, events, createGatewayGates(), ac.signal, 60_000, () => {})
    const keysPath = join(dir, 'vault.keys.json')
    writeFileSync(keysPath, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    const broker = await createMcpBroker({ db, runEpoch, events, permissions, vault: createVaultStore(dir, keysPath), toolBudget: 600 })

    try {
      // Connect large connector tools exceeding the 600B toolBudget so connector tools get pruned, while handback_to_router must remain exempt.
      broker.connectAccount({ id: 'acc-big', connectionId: 'conn-1', label: 'BigApp', endpoint: 'https://example.test/mcp' }, [
        { name: 'huge_tool_1', description: 'X'.repeat(400), action: 'X', access: 'read', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
        { name: 'huge_tool_2', description: 'Y'.repeat(400), action: 'Y', access: 'read', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
      ], Buffer.from('tok'))

      h.admit('Primary worker task', { deterministic: true })
      const worker = h.claim('worker')
      expect(handbackEnabled(db, worker)).toBe(true)

      // Never mount for router, routine, heartbeat, or task_threads.
      h.admit('Router message')
      const router = h.claim('router')
      expect(handbackEnabled(db, router)).toBe(false)
      const thread = transaction(db, () => createTaskThreadInTransaction(db, h.sessionId, {
        localId: 'th-1', title: 'Thread', text: 'Thread work',
      }, { now: 3100, runEpoch, maxPromptBytes }, { key: 'th-1' }))
      if (thread.result !== 'created') throw new Error('thread failed')
      const threadWorker = h.claim('worker', 3101)
      expect(handbackEnabled(db, threadWorker)).toBe(false)
      const routineTurn: TurnV2 = { ...worker, id: randomUUID(), source: 'routine' }
      const heartbeatTurn: TurnV2 = { ...worker, id: randomUUID(), source: 'heartbeat' }
      expect(handbackEnabled(db, routineTurn)).toBe(false)
      expect(handbackEnabled(db, heartbeatTurn)).toBe(false)
      expect(broker.mountHandback(threadWorker, createTurnProgress(projectTurnV1(threadWorker), events, 2), ac.signal, 0)).toBeUndefined()

      // Mount worker tools for primary worker: handback_to_router is mounted despite tight budget, governed, and never calls onExternalCall.
      let externalCall = false
      let accepted: unknown
      const mounted = mountWorkerTools(broker, worker, createTurnProgress(projectTurnV1(worker), events, 2), ac.signal, {
        connectors: [{ accountId: 'acc-big', grantedTools: ['huge_tool_1', 'huge_tool_2'] }],
        workbench: [],
        recall: false,
        message: 'Primary worker task',
        onExternalCall() { externalCall = true },
        handback: {
          hasExternalCall: () => externalCall,
          hasAccepted: () => Boolean(accepted),
          onAccepted(payload) { accepted = payload },
        },
      })
      expect(mounted.handback).toBe(true)
      const handbackServer = mounted.servers.at(-1)!
      expect(mounted.governs(`mcp_${handbackServer.name}_handback_to_router`)).toBe(true)
      const connectorServer = mounted.servers[0]!
      if (!('url' in handbackServer) || !('url' in connectorServer)) throw new Error('expected http mcp server')
      const handbackBearer = handbackServer.headers[0]!.value
      const connectorBearer = connectorServer.headers[0]!.value

      await initMcp(handbackServer.url, handbackBearer)
      await initMcp(connectorServer.url, connectorBearer)
      const listRes = await mcpPost(handbackServer.url, handbackBearer, 'tools/list', {}, 'list')
      expect((await listRes.json() as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name)).toEqual(['handback_to_router'])

      // Block when runtime externalCall is true.
      externalCall = true
      const extBlocked = await mcpPost(handbackServer.url, handbackBearer, 'tools/call', {
        name: 'handback_to_router', arguments: { reason: 'wrong_chain', summary: 'Should block' },
      }, 'ext')
      expect(JSON.parse(((await extBlocked.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text)).toMatchObject({ ok: false, error: 'external_call_already_started' })
      externalCall = false

      // Block when dispatched_unknown operation_receipt exists -> requiresReview: true.
      recordOperation(db, worker, 'op-1', 'POST /items', 'dispatched_unknown', 3200)
      const unkBlocked = await mcpPost(handbackServer.url, handbackBearer, 'tools/call', {
        name: 'handback_to_router', arguments: { reason: 'wrong_chain', summary: 'Unknown op' },
      }, 'unk')
      expect(JSON.parse(((await unkBlocked.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text))
        .toMatchObject({ ok: false, error: 'unknown_external_operation', requiresReview: true })

      // Block when succeeded operation_receipt exists.
      recordOperation(db, worker, 'op-1', 'POST /items', 'succeeded', 3201)
      const sucBlocked = await mcpPost(handbackServer.url, handbackBearer, 'tools/call', {
        name: 'handback_to_router', arguments: { reason: 'wrong_chain', summary: 'Succeeded op' },
      }, 'suc')
      expect(JSON.parse(((await sucBlocked.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text))
        .toMatchObject({ ok: false, error: 'external_operation_already_recorded' })
      db.prepare('DELETE FROM operation_receipts WHERE turn_id = ?').run(worker.id)

      // Block when broker_approvals exists.
      const perm = createPermissionWithOutbox(db, {
        id: randomUUID(), sessionId: worker.sessionId, turnId: worker.id, toolCallId: 'tc-1',
        action: 'Write', targetSummary: 'Target', options: [{ optionId: 'allow_once', kind: 'allow_once' }],
        status: 'pending', createdAtMs: 3205, expiresAtMs: 99_999, runEpoch,
      })!
      db.prepare(`INSERT INTO broker_approvals(permission_id,turn_id,generation,account_id,tool_name,canonical_params_hash,credential_version,grant_id)
        VALUES (? ,?,1,'acc-big','huge_tool_1','hash',1,'g1')`).run(perm.id, worker.id)
      const baBlocked = await mcpPost(handbackServer.url, handbackBearer, 'tools/call', {
        name: 'handback_to_router', arguments: { reason: 'wrong_chain', summary: 'Broker approval' },
      }, 'ba')
      expect(JSON.parse(((await baBlocked.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text))
        .toMatchObject({ ok: false, error: 'broker_approval_already_recorded' })
      db.prepare('DELETE FROM broker_approvals WHERE turn_id = ?').run(worker.id)

      // Block when approved permission_requests exists.
      resolvePermissionAtomic(db, perm.id, { outcome: 'selected', optionId: 'allow_once' }, 3206, runEpoch)
      const permBlocked = await mcpPost(handbackServer.url, handbackBearer, 'tools/call', {
        name: 'handback_to_router', arguments: { reason: 'wrong_chain', summary: 'Approved perm' },
      }, 'perm')
      expect(JSON.parse(((await permBlocked.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text))
        .toMatchObject({ ok: false, error: 'approved_permission_already_recorded' })
      db.prepare('DELETE FROM permission_requests WHERE turn_id = ?').run(worker.id)

      // Clean call succeeds, does NOT trigger onExternalCall, and revokes connector grant (401)!
      const okRes = await mcpPost(handbackServer.url, handbackBearer, 'tools/call', {
        name: 'handback_to_router',
        arguments: { reason: 'wrong_chain', summary: 'Belongs to another task', suggestedAction: 'new_chain' },
      }, 'ok')
      expect(JSON.parse(((await okRes.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text))
        .toMatchObject({ ok: true, accepted: true })
      expect(externalCall).toBe(false)
      expect(accepted).toEqual({ reason: 'wrong_chain', summary: 'Belongs to another task', suggestedAction: 'new_chain' })

      const connectorAfter = await mcpPost(connectorServer.url, connectorBearer, 'tools/list', {}, 'after')
      expect(connectorAfter.status).toBe(401)
      await mounted.revoke()
    } finally {
      ac.abort()
      permissions.close()
      await broker.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('N: commits handback atomically, invalidates C1 binding, preserves Router watermark on newer messages, and protects batches', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'handback-router-'))
  try {
    using db = openDatabase(':memory:')
    const runEpoch = randomUUID()
    const h = setupDb(db, runEpoch)
    const attachments = createAttachmentStore(db, dir)
    const fakeCache = await gatewaySessionCache(db, dir, {
      ...gatewayOptions({ HACHIMI_DATABASE: join(dir, 'db.sqlite'), HACHIMI_AUTH_TOKEN: 'tok' }),
      dataDir: dir,
      launch: { executable: 'agy', args: [], cwd: dir, fakeAgy: { scenarioPath: 's', dumpPath: 'd', gateDir: dir } },
    })

    // Batch R0 with 2 messages -> W1 -> handback -> R_handback must NOT corrupt original batch.
    const m1 = h.admit('First batch item')
    const m2 = h.admit('Second batch item')
    const r0 = claimTask(db, h.sessionId, 'router', runEpoch, m2.message.createdAtMs + 1001)!
    expect(r0.id).toBe(m2.turn.id)
    expect(startRouterBatchPrompt(db, r0)).toBe(true)

    const w1 = insertTask(db, {
      sessionId: h.sessionId, userMessageId: r0.userMessageId, parentTurnId: r0.id, dispatchKey: 'dk-batch',
      source: 'worker', title: 'W1', inputWatermarkSeq: r0.inputWatermarkSeq, memoryRevision: r0.memoryRevision,
      runEpoch, now: 3000,
    })
    db.prepare("INSERT INTO turn_inputs(turn_id,instruction,attachment_ids,desktop,context,allow_workbench_tools,allow_desktop,routing_mode) VALUES (?,'Worker brief','[]',0,?,0,0,'auto')")
      .run(w1.id, JSON.stringify({ maxSettledOrder: 0, routerBatch: { maxPromptBytes, canDispatch: true } }))
    db.prepare("UPDATE router_decisions SET phase='committed', committed_action='dispatch_worker', target_turn_id=?, target_generation=1 WHERE router_turn_id=?")
      .run(w1.id, r0.id)
    completeTask(db, r0, 'completed', 3001, null)

    const w1Claimed = claimTask(db, h.sessionId, 'worker', runEpoch, 3002)!
    const chainId = taskChainId(db, w1Claimed.id)!
    const { lease } = claimWorkerBinding(db, w1Claimed, 1, {
      account: randomUUID(), credential: 'cred', backend: 'local', cwd: dir, project: null,
      reportScope: w1Claimed.id, profile: 'scoped', mcp: 'mcp', digest: 'dig',
    }, { accept: () => undefined, inputDigest: 'in' })!
    startWorkerDelivery(db, lease, { sessionId: 'agy-w1', model: 'hydrogen', thought: 'medium', providerVersion: '1.0' })
    recordWorkerQuiescence(db, lease, { processId: 'p1', processGeneration: 1, modelCallMs: 3003, contextTokens: 100 })

    // If an operation_receipt slipped in concurrently, commitWorkerHandback aborts!
    const slip = { ...w1Claimed }
    recordOperation(db, slip, 'slip-op', 'POST /x', 'dispatched_unknown', 3004)
    recordOperation(db, slip, 'slip-op', 'POST /x', 'succeeded', 3004)
    expect(commitWorkerHandback(db, w1Claimed, { reason: 'wrong_chain', summary: 'Aborted' }, 3005, runEpoch)).toBeUndefined()
    db.prepare('DELETE FROM operation_receipts WHERE turn_id = ?').run(w1Claimed.id)

    const committed = commitWorkerHandback(db, w1Claimed, {
      reason: 'wrong_chain', summary: 'Wrong chain summary', suggestedAction: 'new_chain',
    }, 3010, runEpoch)!
    expect(committed.cancelledTask.executionStatus).toBe('cancelled')
    expect(committed.cancelledTask.reason).toBe('handed_back_to_router')
    expect(db.prepare('SELECT status, invalidation_reason FROM session_bindings WHERE home_scope = ?').get(lease.homeScope))
      .toEqual({ status: 'invalid', invalidation_reason: 'handed_back_to_router' })
    expect(db.prepare('SELECT count(*) AS n FROM worker_handoffs WHERE worker_turn_id = ?').get(w1Claimed.id)).toEqual({ n: 0 })

    const rHandback = committed.routerTurn
    expect(rHandback.source).toBe('router')
    expect(rHandback.executionStatus).toBe('queued')
    expect(readTurnInput(db, rHandback.id).instruction).toBe('Second batch item')
    expect(readRouterDecision(db, rHandback.id)).toMatchObject({ phase: 'pending', allow_fallback_dispatch: 0 })
    expect(handbackEnabled(db, w1Claimed)).toBe(false)
    expect(readRouterHandback(db, rHandback.id)).toMatchObject({
      workerTurnId: w1Claimed.id, chainId, reason: 'wrong_chain', summary: 'Wrong chain summary', suggestedAction: 'new_chain',
    })
    // Max-1 handback constraint prevents a second handback for the same origin.
    expect(commitWorkerHandback(db, w1Claimed, { reason: 'wrong_scope', summary: 'Dup' }, 3011, runEpoch)).toBeUndefined()

    // Claiming R_handback does NOT mutate the original batch.
    const claimedRh = claimTask(db, h.sessionId, 'router', runEpoch, 3020)!
    expect(claimedRh.id).toBe(rHandback.id)
    expect(startRouterBatchPrompt(db, claimedRh)).toBe(true)

    // Case 1: previous.seq === target.seq -> Router long session continues (no watermark reset) with <worker_handback>.
    const privacy = routerPrivacy(db, undefined, Date.now())
    const projection = JSON.stringify({ privacy: privacy.privacy, vault: privacy.vault, radar: privacy.radar, tasks: {}, memory: {}, ambient: {} })
    db.prepare('INSERT INTO router_sessions (primary_session_id, last_consumed_seq, settled_order, memory_revision, ambient_revision, projection_json) VALUES (?, ?, 0, 1, 0, ?)')
      .run(h.sessionId, claimedRh.inputWatermarkSeq, projection)
    const id = await fakeCache.identity('local')
    const mcp = routerDigest(routerToolDeclarations)
    const digest = routerDigest(['fp', 'append', mcp])
    db.prepare(`INSERT INTO session_bindings (home_scope, router_id, account_id, credential_fingerprint, storage_backend, cwd,
      agy_session_id, provider_version, negotiated_model, thought_level, tool_profile, mcp_signature, environment_digest,
      last_model_call_ms, estimated_context_tokens, status) VALUES (?, ?, ?, ?, 'local', ?, 'router-long-1', '1.0', 'neon', 'medium', 'router_coord', ?, ?, ?, 100, 'ready')`)
      .run(randomUUID(), h.sessionId, id.account, id.credential, dir, mcp, digest, Date.now())

    // Simulate newer user message arriving first: previous.seq (99) > target.seq (m2.seq) -> stateless one-shot without watermark rollback!
    db.prepare('UPDATE router_sessions SET last_consumed_seq = 99 WHERE primary_session_id = ?').run(h.sessionId)
    const seenContinuation: unknown[] = []
    const seenBlocks: string[] = []
    const continueSession = createRouterContinuation(db, {
      cache: fakeCache,
      platform: { cwd: dir, backend: 'local', fingerprint: 'fp', available: () => true, systemPromptAppend: 'append' },
      attachments,
    })
    const channel = createRouterChannel(db, async (input) => {
      seenContinuation.push(input.continuation)
      seenBlocks.push(JSON.stringify(input.context?.blocks ?? []))
      return 'completed'
    }, { continueSession, attachments })
    const status = await channel.execute(claimedRh, readTurnInput(db, claimedRh.id), new AbortController().signal, undefined, {
      opening: () => '', onMutation() {}, text() {}, disconnected() {},
    })
    expect(status).toBe('completed')
    expect(seenContinuation).toEqual([undefined])
    expect(seenBlocks[0]).toContain('<worker_handback>')
    expect(seenBlocks[0]).toContain(chainId)
    expect(db.prepare('SELECT last_consumed_seq FROM router_sessions WHERE primary_session_id = ?').get(h.sessionId))
      .toEqual({ last_consumed_seq: 99 })

    // Case 2: previous.seq === target.seq -> continuation is used (does not return stateless).
    db.prepare('UPDATE router_sessions SET last_consumed_seq = ? WHERE primary_session_id = ?').run(claimedRh.inputWatermarkSeq, h.sessionId)
    const seenContinuation2: unknown[] = []
    const channel2 = createRouterChannel(db, async (input) => {
      seenContinuation2.push(input.continuation?.scope.sessionId)
      return 'completed'
    }, { continueSession, attachments })
    await channel2.execute(claimedRh, readTurnInput(db, claimedRh.id), new AbortController().signal, undefined, {
      opening: () => '', onMutation() {}, text() {}, disconnected() {},
    })
    expect(seenContinuation2[0]).toBe('router-long-1')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('O: persists .cache-anchor.json safely, verifies expectedEpoch, preserves healthy ready bindings, and cleans unsafe/corrupt state on startup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'recovery-unit-'))
  try {
    const cacheRoot = await prepareSessionCacheRoot(dir, 'worker')
    const c1 = createSessionCache(cacheRoot)
    const anchor1 = await c1.ensureAnchor()
    expect(anchor1.rotated).toBe(false)
    const anchorPath = join(cacheRoot, '.cache-anchor.json')
    expect(lstatSync(anchorPath).mode & 0o777).toBe(0o600)
    const id1 = await c1.credential(undefined, true)

    // New instance reloads identical account & hmacKey.
    const c2 = createSessionCache(cacheRoot)
    const anchor2 = await c2.ensureAnchor()
    expect(anchor2.rotated).toBe(false)
    expect(await c2.credential(undefined, true)).toEqual(id1)

    // Activate with epoch1, finish, then activate in epoch2 using expectedEpoch: epoch1.
    const epoch1 = randomUUID()
    const epoch2 = randomUUID()
    const scopeId = randomUUID()
    const chainId = randomUUID()
    const agySession = 'agy-' + randomUUID()
    const active1 = await c1.activate({
      format: 1, role: 'worker', mode: 'scoped', homeScope: scopeId, chainId, fence: 1,
      epoch: epoch1, account: id1.account, credential: id1.credential, cwd: dir, reportScope: randomUUID(), mcpServers: [],
    }, true)
    const sessDir = join(active1.home, '.fake-agy', 'sessions')
    mkdirSync(join(active1.home, '.fake-agy'), { recursive: true, mode: 0o700 })
    mkdirSync(sessDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(sessDir, agySession + '.json'), '{"ok":true}', { mode: 0o600 })
    expect(await active1.finish(agySession)).toBe(true)

    // Wrong expectedEpoch fails closed.
    await expect(c2.activate({
      format: 1, role: 'worker', mode: 'scoped', homeScope: scopeId, chainId, fence: 2,
      epoch: epoch2, expectedEpoch: randomUUID(), account: id1.account, credential: id1.credential,
      sessionId: agySession, cwd: dir, reportScope: randomUUID(), mcpServers: [],
    }, true)).rejects.toThrow('session_cache_owner_mismatch')

    // Correct expectedEpoch: epoch1 succeeds across new epoch2!
    const active2 = await c2.activate({
      format: 1, role: 'worker', mode: 'scoped', homeScope: scopeId, chainId, fence: 2,
      epoch: epoch2, expectedEpoch: epoch1, account: id1.account, credential: id1.credential,
      sessionId: agySession, cwd: dir, reportScope: randomUUID(), mcpServers: [],
    }, true)
    expect(await active2.finish(agySession)).toBe(true)

    // Corrupting anchor triggers rotation and invalidates prior credentials.
    writeFileSync(anchorPath, '{corrupted', { mode: 0o600 })
    const c3 = createSessionCache(cacheRoot)
    const rotated = await c3.ensureAnchor()
    expect(rotated.rotated).toBe(true)
    expect(rotated.account).not.toBe(id1.account)

    // Symlink anchor also rotates safely.
    const decoy = join(dir, 'decoy.json')
    writeFileSync(decoy, readFileSync(anchorPath))
    rmSync(anchorPath)
    symlinkSync(decoy, anchorPath)
    const c4 = createSessionCache(cacheRoot)
    expect((await c4.ensureAnchor()).rotated).toBe(true)
    chmodSync(anchorPath, 0o600)

    // Startup reconciliation + shutdown preservation tests.
    const gwDir = mkdtempSync(join(tmpdir(), 'recovery-gw-'))
    try {
      using db = openDatabase(join(gwDir, 'test.sqlite'))
      const h = setupDb(db, epoch1)
      const sessionCache = await gatewaySessionCache(db, gwDir, {
        ...gatewayOptions({ HACHIMI_DATABASE: join(gwDir, 'test.sqlite'), HACHIMI_AUTH_TOKEN: 'tok' }),
        dataDir: gwDir,
        launch: { executable: 'agy', args: [], cwd: gwDir, fakeAgy: { scenarioPath: 's', dumpPath: 'd', gateDir: gwDir } },
      })
      const ident = await sessionCache.identity('local')
      const now = Date.now()

      // 1. Healthy ready binding (must survive shutdown & startup!).
      h.admit('Healthy task', { deterministic: true })
      const healthyW = h.claim('worker', now - 1000)
      const { lease: healthyLease } = claimWorkerBinding(db, healthyW, 1, {
        account: ident.account, credential: ident.credential, backend: 'local', cwd: gwDir, project: null,
        reportScope: healthyW.id, profile: 'scoped', mcp: 'mcp', digest: 'dig',
      }, { accept: () => undefined, inputDigest: 'in' })!
      const hAct = await sessionCache.local.activate({
        format: 1, role: 'worker', mode: 'scoped', homeScope: healthyLease.homeScope, chainId: healthyLease.chainId,
        fence: healthyLease.fence, epoch: epoch1, account: ident.account, credential: ident.credential,
        cwd: gwDir, reportScope: healthyW.id, mcpServers: [],
      }, true)
      mkdirSync(join(hAct.home, '.fake-agy'), { recursive: true, mode: 0o700 })
      mkdirSync(join(hAct.home, '.fake-agy', 'sessions'), { recursive: true, mode: 0o700 })
      writeFileSync(join(hAct.home, '.fake-agy', 'sessions', 'agy-healthy.json'), '{"h":1}', { mode: 0o600 })
      expect(await hAct.finish('agy-healthy')).toBe(true)
      startWorkerDelivery(db, healthyLease, { sessionId: 'agy-healthy', model: 'hydrogen', thought: 'medium', providerVersion: '1.0' })
      recordWorkerQuiescence(db, healthyLease, { processId: 'p1', processGeneration: 1, modelCallMs: now - 500, contextTokens: 100 })
      completeTask(db, healthyW, 'completed', now - 400, null, { text: 'ok', attachments: [] })

      // Router state should be cleared on shutdown & startup, while healthy Worker binding stays ready.
      db.prepare('INSERT INTO router_sessions (primary_session_id, last_consumed_seq) VALUES (?, 5)').run(h.sessionId)
      db.prepare(`INSERT INTO session_bindings (home_scope, router_id, account_id, credential_fingerprint, storage_backend, cwd,
        agy_session_id, negotiated_model, tool_profile, mcp_signature, environment_digest, status)
        VALUES (?, ?, ?, ?, 'local', ?, 'agy-router', 'neon', 'router_coord', 'm', 'd', 'ready')`)
        .run(randomUUID(), h.sessionId, ident.account, ident.credential, gwDir)
      await preserveWorkerCacheOnShutdown(sessionCache, 'gateway_close')
      expect(db.prepare('SELECT last_consumed_seq FROM router_sessions WHERE primary_session_id = ?').get(h.sessionId)).toEqual({ last_consumed_seq: 0 })
      expect(db.prepare('SELECT status FROM session_bindings WHERE home_scope = ?').get(healthyLease.homeScope)).toEqual({ status: 'ready' })

      // Create 4 concurrent worker turns representing the 4 crash scenarios.
      const makeRunningWorker = (title: string, startedAtMs: number) => {
        const msg = insertTimelineMessage(db, {
          id: randomUUID(), sessionId: h.sessionId, turnId: null, role: 'user', localId: null,
          text: title, attachments: [], createdAtMs: startedAtMs,
        })
        const created = insertTask(db, {
          sessionId: h.sessionId, userMessageId: msg.id, source: 'worker', title,
          inputWatermarkSeq: msg.seq, memoryRevision: 1, runEpoch: epoch1, now: startedAtMs,
        })
        db.prepare('INSERT INTO turn_inputs(turn_id, instruction, attachment_ids) VALUES (?, ?, \'[]\')').run(created.id, title)
        return claimTask(db, h.sessionId, 'worker', epoch1, startedAtMs)!
      }

      // 2. Untouched pre-prompt prepared worker -> requeued to queued.
      const prepW = makeRunningWorker('Untouched prepared', now - 500)
      claimWorkerBinding(db, prepW, 1, {
        account: ident.account, credential: ident.credential, backend: 'local', cwd: gwDir, project: null,
        reportScope: prepW.id, profile: 'scoped', mcp: 'mcp', digest: 'dig',
      }, { accept: () => undefined, inputDigest: 'in' })

      // 3. Unsafe sending worker -> interrupted_unknown + invalidated.
      const sendW = makeRunningWorker('Unsafe sending', now - 500)
      const { lease: sendLease } = claimWorkerBinding(db, sendW, 1, {
        account: ident.account, credential: ident.credential, backend: 'local', cwd: gwDir, project: null,
        reportScope: sendW.id, profile: 'scoped', mcp: 'mcp', digest: 'dig',
      }, { accept: () => undefined, inputDigest: 'in' })!
      startWorkerDelivery(db, sendLease, { sessionId: 'agy-send', model: 'hydrogen', thought: 'medium', providerVersion: '1.0' })

      // 4. Unsafe worker with non-empty reports/<turn.id> -> interrupted_unknown.
      const repW = makeRunningWorker('Report present', now - 500)
      mkdirSync(join(gwDir, 'reports', repW.id), { recursive: true })
      writeFileSync(join(gwDir, 'reports', repW.id, 'draft.md'), 'partial')

      // 5. Unsafe worker > 15m old -> interrupted_unknown.
      const oldW = makeRunningWorker('Too old', now - 16 * 60_000)
      db.prepare('UPDATE turns SET started_at_ms = ?, heartbeat_at_ms = ? WHERE id = ?').run(now - 16 * 60_000, now - 16 * 60_000, oldW.id)

      // 6. Orphan store & run dirs -> purged.
      const orphanStore = join(sessionCache.local.root, 'store', randomUUID())
      const orphanRun = join(sessionCache.local.root, 'run', randomUUID())
      mkdirSync(orphanStore, { recursive: true })
      mkdirSync(orphanRun, { recursive: true })

      const summary = await reconcileWorkerSessionsOnStartup({
        db, sessionCache, workspace: gwDir, runEpoch: epoch2, now, fake: true,
      })
      expect(summary.requeued).toBe(1)
      expect(summary.interrupted).toBe(3)
      expect(summary.keptBindings).toBe(1)
      expect(findTask(db, prepW.id)?.executionStatus).toBe('queued')
      expect(findTask(db, sendW.id)?.executionStatus).toBe('interrupted_unknown')
      expect(findTask(db, repW.id)?.executionStatus).toBe('interrupted_unknown')
      expect(findTask(db, oldW.id)?.executionStatus).toBe('interrupted_unknown')
      expect(db.prepare('SELECT status, last_run_epoch FROM session_bindings WHERE home_scope = ?').get(healthyLease.homeScope))
        .toEqual({ status: 'ready', last_run_epoch: epoch1 })
      expect(await sessionCache.local.listStoreScopes()).toEqual([healthyLease.homeScope])
      expect(await sessionCache.local.listRunScopes()).toEqual([])
    } finally {
      rmSync(gwDir, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('O: marks remaining unsafe workers interrupted_unknown and invalidates corrupt/expired/cred-mismatched ready bindings', async () => {
  const gwDir = mkdtempSync(join(tmpdir(), 'recovery-extra-'))
  try {
    using db = openDatabase(join(gwDir, 'test.sqlite'))
    const epoch1 = randomUUID()
    const epoch2 = randomUUID()
    const h = setupDb(db, epoch1)
    const sessionCache = await gatewaySessionCache(db, gwDir, {
      ...gatewayOptions({ HACHIMI_DATABASE: join(gwDir, 'test.sqlite'), HACHIMI_AUTH_TOKEN: 'tok' }),
      dataDir: gwDir,
      launch: { executable: 'agy', args: [], cwd: gwDir, fakeAgy: { scenarioPath: 's', dumpPath: 'd', gateDir: gwDir } },
    })
    const ident = await sessionCache.identity('local')
    const now = Date.now()

    const makeRunningWorker = (title: string) => {
      const msg = insertTimelineMessage(db, {
        id: randomUUID(), sessionId: h.sessionId, turnId: null, role: 'user', localId: null,
        text: title, attachments: [], createdAtMs: now - 500,
      })
      const created = insertTask(db, {
        sessionId: h.sessionId, userMessageId: msg.id, source: 'worker', title,
        inputWatermarkSeq: msg.seq, memoryRevision: 1, runEpoch: epoch1, now: now - 500,
      })
      db.prepare('INSERT INTO turn_inputs(turn_id, instruction, attachment_ids) VALUES (?, ?, \'[]\')').run(created.id, title)
      return claimTask(db, h.sessionId, 'worker', epoch1, now - 500)!
    }

    // Unsafe: operation_receipts, broker_approvals, approved permission_requests, residual run/<scope>, prior abandoned delivery, worker_handbacks.
    const wReceipt = makeRunningWorker('w-receipt')
    recordOperation(db, wReceipt, 'op-1', 'POST /x', 'dispatched_unknown', now - 400)

    const wApproval = makeRunningWorker('w-approval')
    saveBrokerAccount(db, { id: 'a', connectionId: 'c', label: 'A', endpoint: 'https://example.test/mcp', recordId: 'r', bindingHash: 'bh', recordVersion: 1 })
    const p1 = createPermissionWithOutbox(db, {
      id: randomUUID(), sessionId: h.sessionId, turnId: wApproval.id, toolCallId: 'tc-1',
      action: 'W', targetSummary: 'T', options: [{ optionId: 'allow_once', kind: 'allow_once' }],
      status: 'pending', createdAtMs: now - 400, expiresAtMs: now + 60_000, runEpoch: epoch1,
    })!
    db.prepare("INSERT INTO broker_approvals(permission_id,turn_id,generation,account_id,tool_name,canonical_params_hash,credential_version,grant_id) VALUES (?, ?, 1, 'a', 't', 'h', 1, 'g')")
      .run(p1.id, wApproval.id)

    const wPerm = makeRunningWorker('w-perm')
    const p2 = createPermissionWithOutbox(db, {
      id: randomUUID(), sessionId: h.sessionId, turnId: wPerm.id, toolCallId: 'tc-2',
      action: 'W', targetSummary: 'T', options: [{ optionId: 'allow_once', kind: 'allow_once' }],
      status: 'pending', createdAtMs: now - 400, expiresAtMs: now + 60_000, runEpoch: epoch1,
    })!
    resolvePermissionAtomic(db, p2.id, { outcome: 'selected', optionId: 'allow_once' }, now - 300, epoch1)

    const wRunDir = makeRunningWorker('w-rundir')
    const { lease: runLease } = claimWorkerBinding(db, wRunDir, 1, {
      account: ident.account, credential: ident.credential, backend: 'local', cwd: gwDir, project: null,
      reportScope: wRunDir.id, profile: 'scoped', mcp: 'mcp', digest: 'dig',
    }, { accept: () => undefined, inputDigest: 'in' })!
    mkdirSync(join(sessionCache.local.root, 'run', runLease.homeScope), { recursive: true, mode: 0o700 })

    const wAbandoned = makeRunningWorker('w-abandoned')
    const { lease: abLease } = claimWorkerBinding(db, wAbandoned, 1, {
      account: ident.account, credential: ident.credential, backend: 'local', cwd: gwDir, project: null,
      reportScope: wAbandoned.id, profile: 'scoped', mcp: 'mcp', digest: 'dig',
    }, { accept: () => undefined, inputDigest: 'in' })!
    db.prepare("UPDATE session_deliveries SET state = 'abandoned' WHERE id = ?").run(abLease.deliveryId)

    const wHandback = makeRunningWorker('w-handback')
    const hbRouter = insertTask(db, {
      sessionId: h.sessionId, userMessageId: wHandback.userMessageId, source: 'router', title: 'R',
      inputWatermarkSeq: wHandback.inputWatermarkSeq, memoryRevision: 1, runEpoch: epoch1, now: now - 300,
    })
    db.prepare(`INSERT INTO worker_handbacks(id,worker_turn_id,worker_generation,chain_id,primary_session_id,origin_user_message_id,reason,summary,router_turn_id,created_at_ms)
      VALUES (?, ?, 1, NULL, ?, ?, 'wrong_scope', 's', ?, ?)`).run(randomUUID(), wHandback.id, h.sessionId, wHandback.userMessageId, hbRouter.id, now - 300)

    // Ready bindings that are corrupt, idle-expired, token-exceeded, and cred-mismatched.
    const makeReadyBinding = async (label: string, overrides: { ageMs?: number; tokens?: number; cred?: string; corruptManifest?: boolean }) => {
      const w = makeRunningWorker(label)
      const { lease } = claimWorkerBinding(db, w, 1, {
        account: ident.account, credential: overrides.cred ?? ident.credential, backend: 'local', cwd: gwDir, project: null,
        reportScope: w.id, profile: 'scoped', mcp: 'mcp', digest: 'dig',
      }, { accept: () => undefined, inputDigest: 'in' })!
      const act = await sessionCache.local.activate({
        format: 1, role: 'worker', mode: 'scoped', homeScope: lease.homeScope, chainId: lease.chainId,
        fence: lease.fence, epoch: epoch1, account: ident.account, credential: overrides.cred ?? ident.credential,
        cwd: gwDir, reportScope: w.id, mcpServers: [],
      }, true)
      mkdirSync(join(act.home, '.fake-agy'), { recursive: true, mode: 0o700 })
      mkdirSync(join(act.home, '.fake-agy', 'sessions'), { recursive: true, mode: 0o700 })
      const sess = 'agy-' + label
      writeFileSync(join(act.home, '.fake-agy', 'sessions', sess + '.json'), '{"ok":1}', { mode: 0o600 })
      await act.finish(sess)
      startWorkerDelivery(db, lease, { sessionId: sess, model: 'hydrogen', thought: 'medium', providerVersion: '1.0' })
      recordWorkerQuiescence(db, lease, {
        processId: 'p', processGeneration: 1,
        modelCallMs: now - (overrides.ageMs ?? 500),
        contextTokens: overrides.tokens ?? 100,
      })
      completeTask(db, w, 'completed', now - 100, null, { text: 'done', attachments: [] })
      if (overrides.corruptManifest) {
        writeFileSync(join(sessionCache.local.root, 'store', lease.homeScope, 'manifest.json'), '{bad', { mode: 0o600 })
      }
      return lease.homeScope
    }

    const sCorrupt = await makeReadyBinding('corrupt', { corruptManifest: true })
    const sIdle = await makeReadyBinding('idle', { ageMs: 61 * 60_000 })
    const sTokens = await makeReadyBinding('tokens', { tokens: 250_000 })
    const sCred = await makeReadyBinding('cred', { cred: '0'.repeat(64) })

    const summary = await reconcileWorkerSessionsOnStartup({
      db, sessionCache, workspace: gwDir, runEpoch: epoch2, now, fake: true,
    })
    expect(summary.interrupted).toBe(6)
    expect(summary.invalidatedBindings).toBe(4)
    expect(summary.keptBindings).toBe(0)
    for (const id of [wReceipt.id, wApproval.id, wPerm.id, wRunDir.id, wAbandoned.id, wHandback.id]) {
      expect(findTask(db, id)?.executionStatus).toBe('interrupted_unknown')
    }
    for (const scope of [sCorrupt, sIdle, sTokens, sCred]) {
      expect(db.prepare('SELECT status FROM session_bindings WHERE home_scope = ?').get(scope)).toEqual({ status: 'invalid' })
    }
    expect(await sessionCache.local.listStoreScopes()).toEqual([])
  } finally {
    rmSync(gwDir, { recursive: true, force: true })
  }
})

it('O: invalidates Worker cache when antigravity-oauth-token changes across restart (non-fake)', async () => {
  const gwDir = mkdtempSync(join(tmpdir(), 'recovery-token-'))
  try {
    const agyHome = join(gwDir, 'agy-home')
    const cliDir = join(agyHome, '.gemini', 'antigravity-cli')
    mkdirSync(cliDir, { recursive: true, mode: 0o700 })
    const tokenPath = join(cliDir, 'antigravity-oauth-token')
    writeFileSync(tokenPath, 'token-account-A', { mode: 0o600 })

    using db = openDatabase(join(gwDir, 'test.sqlite'))
    const epoch1 = randomUUID()
    const epoch2 = randomUUID()
    const h = setupDb(db, epoch1)
    const opts = {
      ...gatewayOptions({ HACHIMI_DATABASE: join(gwDir, 'test.sqlite'), HACHIMI_AUTH_TOKEN: 'tok' }),
      dataDir: gwDir,
      localAgyHome: agyHome,
      launch: { executable: 'agy', args: [], cwd: gwDir },
    }
    const cache1 = await gatewaySessionCache(db, gwDir, opts)
    const id1 = await cache1.identity('local')
    expect(id1.reusable).toBe(true)

    h.admit('Token A work', { deterministic: true })
    const w1 = h.claim('worker')
    const { lease } = claimWorkerBinding(db, w1, 1, {
      account: id1.account, credential: id1.credential, backend: 'local', cwd: gwDir, project: null,
      reportScope: w1.id, profile: 'scoped', mcp: 'mcp', digest: 'dig',
    }, { accept: () => undefined, inputDigest: 'in' })!
    const act = await cache1.local.activate({
      format: 1, role: 'worker', mode: 'scoped', homeScope: lease.homeScope, chainId: lease.chainId,
      fence: lease.fence, epoch: epoch1, account: id1.account, credential: id1.credential,
      cwd: gwDir, reportScope: w1.id, mcpServers: [],
    }, false)
    const convDir = join(act.home, '.gemini', 'antigravity-cli', 'conversations')
    mkdirSync(join(act.home, '.gemini'), { recursive: true, mode: 0o700 })
    mkdirSync(join(act.home, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 })
    mkdirSync(convDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(convDir, 'sess-tok.db'), 'sqlite-bytes', { mode: 0o600 })
    expect(await act.finish('sess-tok')).toBe(true)
    startWorkerDelivery(db, lease, { sessionId: 'sess-tok', model: 'hydrogen', thought: 'medium', providerVersion: '1.0' })
    recordWorkerQuiescence(db, lease, { processId: 'p1', processGeneration: 1, modelCallMs: Date.now() - 500, contextTokens: 100 })
    completeTask(db, w1, 'completed', Date.now() - 400, null, { text: 'ok', attachments: [] })

    // Same token across restart -> binding preserved!
    const cache2 = await gatewaySessionCache(db, gwDir, opts)
    const sameRes = await reconcileWorkerSessionsOnStartup({ db, sessionCache: cache2, workspace: gwDir, runEpoch: epoch2, fake: false })
    expect(sameRes.keptBindings).toBe(1)

    // Token file changes across restart -> Worker cache invalidated & purged!
    writeFileSync(tokenPath, 'token-account-B', { mode: 0o600 })
    const cache3 = await gatewaySessionCache(db, gwDir, opts)
    const changedRes = await reconcileWorkerSessionsOnStartup({ db, sessionCache: cache3, workspace: gwDir, runEpoch: randomUUID(), fake: false })
    expect(changedRes.keptBindings).toBe(0)
    expect(changedRes.invalidatedBindings).toBe(1)
    expect(db.prepare('SELECT status, invalidation_reason FROM session_bindings WHERE home_scope = ?').get(lease.homeScope))
      .toEqual({ status: 'invalid', invalidation_reason: 'worker_account_changed' })
    expect(await cache3.local.listStoreScopes()).toEqual([])
  } finally {
    rmSync(gwDir, { recursive: true, force: true })
  }
})

it('R3: rejects handback_to_router in gen 2 when gen 1 recorded connector operations, approvals, or permissions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'handback-r3-'))
  try {
    using db = openDatabase(':memory:')
    const runEpoch = randomUUID()
    const h = setupDb(db, runEpoch)
    const events = createGatewayEvents()
    const ac = new AbortController()
    const permissions = createPermissionCoordinator(db, runEpoch, events, createGatewayGates(), ac.signal, 60_000, () => {})
    const keysPath = join(dir, 'vault.keys.json')
    writeFileSync(keysPath, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    const broker = await createMcpBroker({ db, runEpoch, events, permissions, vault: createVaultStore(dir, keysPath) })
    try {
      broker.connectAccount({ id: 'acc-1', connectionId: 'conn-1', label: 'App', endpoint: 'https://example.test/mcp' }, [
        { name: 'write_item', description: 'Write item', action: 'Write', access: 'write', inputSchema: { type: 'object' } },
      ], Buffer.from('tok'))

      h.admit('Write connector record', { deterministic: true })
      const gen1 = h.claim('worker', 3000)
      const chainId = taskChainId(db, gen1.id)!
      recordOperation(db, gen1, 'op-gen1', 'POST /items', 'dispatched_unknown', 3010)
      recordOperation(db, gen1, 'op-gen1', 'POST /items', 'succeeded', 3011)

      const cancelling = beginCancellation(db, h.sessionId, gen1.id, gen1.generation, 3020, 'Adjust the write')!
      const gen2Queued = settleCancellation(db, cancelling.task, 3025, runEpoch, true)!.successor!
      const gen2 = claimTask(db, h.sessionId, 'worker', runEpoch, 3030)!
      expect(gen2.id).toBe(gen2Queued.id)
      expect(gen2.generation).toBe(2)

      // Gen 2 must NOT be eligible for handback, must NOT mount handback_to_router, and commitWorkerHandback must NOT re-dispatch.
      expect(handbackEnabled(db, gen2)).toBe(false)
      expect(checkHandbackEligibility(db, gen2)).toEqual({ ok: false, error: 'external_operation_already_recorded' })
      expect(broker.mountHandback(gen2, createTurnProgress(projectTurnV1(gen2), events, 2), ac.signal, 0)).toBeUndefined()
      const mounted = mountWorkerTools(broker, gen2, createTurnProgress(projectTurnV1(gen2), events, 2), ac.signal, {
        connectors: [{ accountId: 'acc-1', grantedTools: ['write_item'] }],
        workbench: [],
        recall: false,
        message: 'Adjust the write',
        onExternalCall() {},
        handback: { hasExternalCall: () => false, hasAccepted: () => false, onAccepted() {} },
      })
      expect(mounted.handback).toBe(false)
      await mounted.revoke()

      const turnsBefore = db.prepare('SELECT count(*) AS n FROM turns').get()
      expect(commitWorkerHandback(db, gen2, { reason: 'wrong_chain', summary: 'Should not hand back' }, 3035, runEpoch)).toBeUndefined()
      expect(db.prepare('SELECT count(*) AS n FROM turns').get()).toEqual(turnsBefore)
      expect(db.prepare('SELECT count(*) AS n FROM worker_handbacks').get()).toEqual({ n: 0 })
      expect(findTask(db, gen2.id)?.executionStatus).toBe('running')

      // Also check broker_approvals and approved permission_requests on gen 1 block gen 2 handback.
      db.prepare('DELETE FROM operation_receipts WHERE turn_id = ?').run(gen1.id)
      db.prepare("UPDATE turns SET execution_status = 'running', ended_at_ms = NULL WHERE id = ?").run(gen1.id)
      const perm = createPermissionWithOutbox(db, {
        id: randomUUID(), sessionId: h.sessionId, turnId: gen1.id, toolCallId: 'tc-gen1',
        action: 'Write', targetSummary: 'Target', options: [{ optionId: 'allow_once', kind: 'allow_once' }],
        status: 'pending', createdAtMs: 3040, expiresAtMs: 99_999, runEpoch,
      })!
      db.prepare("UPDATE turns SET execution_status = 'cancelled', ended_at_ms = started_at_ms WHERE id = ?").run(gen1.id)
      db.prepare(`INSERT INTO broker_approvals(permission_id,turn_id,generation,account_id,tool_name,canonical_params_hash,credential_version,grant_id)
        VALUES (?, ?, 1, 'acc-1', 'write_item', 'hash', 1, 'g1')`).run(perm.id, gen1.id)
      expect(handbackEnabled(db, gen2)).toBe(false)
      expect(checkHandbackEligibility(db, gen2)).toEqual({ ok: false, error: 'broker_approval_already_recorded' })

      db.prepare('DELETE FROM broker_approvals WHERE turn_id = ?').run(gen1.id)
      resolvePermissionAtomic(db, perm.id, { outcome: 'selected', optionId: 'allow_once' }, 3045, runEpoch)
      expect(handbackEnabled(db, gen2)).toBe(false)
      expect(checkHandbackEligibility(db, gen2)).toEqual({ ok: false, error: 'approved_permission_already_recorded' })

      // A separate user message later dispatched onto the SAME chainId (with no external ops of its own) CAN still hand back.
      completeTask(db, gen2, 'completed', 3050, null, { text: 'done', attachments: [] })
      h.admit('Follow-up message that belongs elsewhere')
      const router = h.claim('router', 5000)
      const followWorker = insertTask(db, {
        sessionId: h.sessionId, userMessageId: router.userMessageId, parentTurnId: router.id, dispatchKey: 'dk-follow',
        source: 'worker', title: 'Follow', inputWatermarkSeq: router.inputWatermarkSeq, memoryRevision: router.memoryRevision,
        runEpoch, now: 5001,
      })
      db.prepare("INSERT INTO turn_inputs(turn_id,instruction,attachment_ids,desktop,context,allow_workbench_tools,allow_desktop,routing_mode) VALUES (?,'Follow','[]',0,NULL,0,0,'auto')").run(followWorker.id)
      db.prepare('INSERT INTO task_chain_turns(turn_id, chain_id) VALUES (?, ?)').run(followWorker.id, chainId)
      const claimedFollow = claimTask(db, h.sessionId, 'worker', runEpoch, 5002)!
      expect(claimedFollow.id).toBe(followWorker.id)
      expect(handbackEnabled(db, claimedFollow)).toBe(true)
      expect(checkHandbackEligibility(db, claimedFollow)).toEqual({ ok: true })
    } finally {
      ac.abort()
      permissions.close()
      await broker.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
