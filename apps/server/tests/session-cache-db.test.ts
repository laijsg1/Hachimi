import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { openDatabase, transaction } from '../src/db/database.ts'
import { admitTaskThreadMessage, createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { claimTask, completeTask, hasQueuedUserWorker, insertTask } from '../src/db/primary-tasks.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { importLegacyMemory, workerMemoryAt } from '../src/db/memory-items.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { hasExternalForget } from '../src/db/memory-privacy.ts'
import { workerMemoryChanges } from '../src/db/memory-diff.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { saveState } from '../src/db/runtime-state.ts'
import { beginCancellation, recordOperation, settleCancellation } from '../src/db/steering.ts'
import { canRemoveChainWorkdir, committedWorkerMemoryRevision, exposedWorkerMemoryRevision, claimWorkerBinding, finishPurgedBinding, recordWorkerMemoryTarget, recordWorkerQuiescence, rebindWorkerDelivery, retireWorkerBindings, retireWorkerPrivacyBindings, startWorkerDelivery } from '../src/db/session-bindings.ts'
import { invalidRouterScopes } from '../src/db/router-sessions.ts'
import { ensureTaskChain, taskChainId } from '../src/db/task-chains.ts'
import { findTaskThread } from '../src/db/task-threads.ts'
import { dispatchInTransaction } from '../src/db/worker-dispatches.ts'
import { createSession } from '../src/db/sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { beginModelUsage, finishModelUsage } from '../src/db/model-usage.ts'
import { insertRouterDecision } from '../src/db/router-owner.ts'
import { readRouterCheck } from '../src/db/router-checks.ts'
import { createRoutineScheduler } from '../src/proactive/routines.ts'
import { AdaptiveModelRouter } from '../src/services/adaptive-model-router.ts'
import { createAttachmentStore } from '../src/services/attachments.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { gatewayOptions } from '../src/services/gateway-options.ts'
import { gatewaySessionCache } from '../src/services/gateway-session-cache.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryWorker } from '../src/services/primary-worker.ts'
import { prepareWorkerAttempt, removeWorkerReportDir } from '../src/services/worker-attempt-environment.ts'
import { formatMcpCapabilitySignature, mcpAuthorizationTightened, toolCapabilityMap } from '../src/services/broker-tools.ts'
import { createWaitTool } from '../src/services/workbench-tools.ts'
import { workerBindingMismatch } from '../src/services/worker-continuation.ts'
import type { StoredBinding } from '../src/db/session-bindings.ts'
import type { UsageAttempt, UsageCapture } from '../src/model-usage-types.ts'
import { checkLatestReopen } from './support/schema.ts'

const tables = ['task_chains', 'task_chain_turns', 'router_sessions', 'session_bindings', 'session_deliveries']
const epoch = randomUUID()
const now = Date.now()
const admit = { now, runEpoch: epoch, maxPromptBytes: 12 * 1024 ** 2 }
const env = {
  account: randomUUID(), credential: 'fingerprint', backend: 'local', cwd: '/isolated', project: null,
  reportScope: randomUUID(), profile: 'scoped', mcp: formatMcpCapabilitySignature({ v: 2, connectors: {}, serverNames: {} }), digest: 'policy',
}
const select = { inputDigest: 'd'.repeat(64), accept: () => undefined }

function thread(db: ReturnType<typeof openDatabase>, primary: string) {
  const first = transaction(db, () => createTaskThreadInTransaction(db, primary,
    { localId: 'create', text: 'starting request' }, admit, { key: 'test' }))
  if (first.result !== 'created') throw new Error('could not create thread')
  return first
}

function withFile(check: (path: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'hachimi-session-cache-test-'))
  try { check(join(root, 'cache.sqlite')) }
  finally { rmSync(root, { recursive: true, force: true }) }
}

it('keeps the v19 target and lazily assigns a legacy queued child only after v20', () => withFile((path) => {
  const { first, primary } = (() => {
    using db = openDatabase(path, 19)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 19 })
    const primary = initializePrimary(db, now)
    return { primary, first: thread(db, primary) }
  })()
  {
    using db = openDatabase(path, 19)
    expect(db.prepare('SELECT id FROM turns WHERE execution_status=\'queued\'').get()?.id).toBe(first.turn.id)
    expect(db.prepare('SELECT name FROM pragma_table_list WHERE name IN (?,?,?,?,?)').all(...tables)).toEqual([])
  }
  checkLatestReopen(path, (db) => {
    expect(db.prepare('SELECT name,strict FROM pragma_table_list WHERE name IN (?,?,?,?,?) ORDER BY name').all(...tables))
      .toEqual(tables.toSorted().map((name) => ({ name, strict: 1 })))
  })
  using db = openDatabase(path)
  expect(db.prepare('SELECT * FROM task_chains').all()).toEqual([])
  const claimed = claimTask(db, primary, 'worker', epoch, now + 1)
  expect(claimed?.id).toBe(first.turn.id)
  expect(taskChainId(db, first.turn.id)).toEqual(expect.any(String))
  expect(() => openDatabase(path, 19)).toThrow('不支持的数据库版本')
}))

it.each(['busy', 'ready', 'compacted'])('marks every existing ready binding for the new format on upgrade (%s)', state => withFile((path) => {
  const home = (() => {
    using db = openDatabase(path, 30)
    const primary = initializePrimary(db, now)
    thread(db, primary)
    const task = claimTask(db, primary, 'worker', epoch, now)!
    const { lease } = claimWorkerBinding(db, task, 1, env, select)!
    if (state !== 'busy') {
      startWorkerDelivery(db, lease, { sessionId: randomUUID(), model: 'hydrogen', thought: 'medium', providerVersion: '1.0' })
      recordWorkerQuiescence(db, lease, { processId: 'v30', processGeneration: 1, modelCallMs: now, contextTokens: 200 })
      completeTask(db, task, 'completed', now + 1, null, { text: 'done', attachments: [] })
      if (state === 'compacted') db.prepare('UPDATE session_bindings SET auto_compacted_at_ms=last_model_call_ms WHERE home_scope=?').run(lease.homeScope)
    }
    return lease.homeScope
  })()
  {
    using db = openDatabase(path)
    const value = () => db.prepare('SELECT memory_reseed_pending FROM session_bindings WHERE home_scope=?').get(home)?.memory_reseed_pending
    const set = db.prepare('UPDATE session_bindings SET memory_reseed_pending=? WHERE home_scope=?')
    expect(value()).toBe(Number(state !== 'busy'))
    expect(() => set.run(2, home)).toThrow(/CHECK/u)
    expect(() => set.run(null, home)).toThrow(/NOT NULL/u)
    set.run(1, home)
  }
  checkLatestReopen(path, db => {
    expect(db.prepare('SELECT memory_reseed_pending FROM session_bindings WHERE home_scope=?').get(home)?.memory_reseed_pending).toBe(1)
  })
}))

it('rolls back every DDL change when a late v20 index conflicts', () => withFile((path) => {
  {
    using db = openDatabase(path, 19)
    db.exec('CREATE INDEX sc_physical_call ON usage_calls(acp_session_id)')
  }
  expect(() => openDatabase(path)).toThrow(/sc_physical_call/u)
  using db = openDatabase(path, 19)
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'sc_%' ORDER BY name").all()).toEqual([{ name: 'sc_physical_call' }])
  expect(db.prepare("SELECT name FROM pragma_table_info('usage_calls') WHERE name='home_scope'").get()).toBeUndefined()
}))

it('invalidates a cold-created session on cancel and serializes its successor across DB handles', () => withFile((path) => {
  using db = openDatabase(path)
  using parallel = openDatabase(path)
  const primary = initializePrimary(db, now)
  const first = thread(db, primary)
  const follow = admitTaskThreadMessage(db, first.taskThread.sessionId, { localId: 'follow', text: 'next' }, admit)
  if (follow.result !== 'created') throw new Error('could not append')
  const task = claimTask(db, primary, 'worker', epoch, now + 1)!
  const id = taskChainId(db, task.id)
  expect(taskChainId(db, follow.turn.id)).toBe(id)
  const { lease } = claimWorkerBinding(db, task, 1, env, select)!
  expect(claimWorkerBinding(parallel, task, 1, env, select)).toBeUndefined()
  const setup = { sessionId: randomUUID(), model: 'hydrogen', thought: 'medium', providerVersion: '1.0' }
  expect(startWorkerDelivery(db, lease, setup)).toBe(true)
  expect(rebindWorkerDelivery(parallel, lease, task, 1, env, select.inputDigest)).toBeUndefined()
  const cancel = beginCancellation(db, task.sessionId, task.id, task.generation, now + 2, 'new direction')!
  expect(db.prepare('SELECT status FROM session_bindings').get()).toEqual({ status: 'draining' })
  expect(claimTask(parallel, primary, 'worker', epoch, now + 3)).toBeUndefined()
  const proof = { processId: randomUUID(), processGeneration: 1, modelCallMs: now + 2, contextTokens: 100 }
  expect(recordWorkerQuiescence(db, lease, proof)).toBe(true)
  const successor = settleCancellation(db, cancel.task, now + 4, epoch, true)?.successor
  expect(successor?.generation).toBe(task.generation + 1)
  expect(taskChainId(db, successor!.id)).toBe(id)
  const next = claimTask(parallel, primary, 'worker', epoch, now + 5)!
  const resumed = claimWorkerBinding(db, next, 1, { ...env, reportScope: randomUUID() }, select)!
  expect(resumed.lease.homeScope).not.toBe(lease.homeScope)
  expect(db.prepare('SELECT status FROM session_bindings WHERE home_scope=?').get(lease.homeScope)?.status).toBe('invalid')
  expect(recordWorkerQuiescence(db, lease, proof)).toBe(false)
}))

it.each(['completed', 'cancelled'] as const)('uses only confirmed worker self writes when the delivery is %s', status => {
  using db = openDatabase(':memory:')
  const primary = initializePrimary(db, now)
  thread(db, primary)
  const task = claimTask(db, primary, 'worker', epoch, now)!
  const { lease } = claimWorkerBinding(db, task, 1, env, select)!
  startWorkerDelivery(db, lease, { sessionId: randomUUID(), model: 'neon', thought: 'medium', providerVersion: '1' })
  const deliveryId = Number(db.prepare('SELECT rowid FROM session_deliveries WHERE id=?').get(lease.deliveryId)!.rowid)
  commitMemoryEdits(db, [{ op: 'add', bucket: 'user', content: 'own' }], { snapshotRevision: 1,
    author: { kind: 'thread', scope: lease.homeScope, deliveryId, turnId: task.id }, now, redact: s => s })
  const delta = () => workerMemoryChanges(db, lease.homeScope, 1, 2)
  expect(delta()).toEqual(['+ [u1] own'])
  recordWorkerQuiescence(db, lease, { processId: 'proc', processGeneration: 1, modelCallMs: now, contextTokens: 100 })
  completeTask(db, task, status, now + 1, null, status === 'completed' ? { text: 'done', attachments: [] } : undefined)
  expect(delta()).toEqual(status === 'completed' ? [] : ['+ [u1] own'])
  expect(workerMemoryChanges(db, 'different-home', 1, 2)).toEqual(['+ [u1] own'])
})

it.each([false, true])('tracks committed and exposed revisions independently after a cancelled resume (forget=%s)', forget => {
  using db = openDatabase(':memory:')
  const primary = initializePrimary(db, now)
  const first = thread(db, primary)
  const task = claimTask(db, primary, 'worker', epoch, now)!
  const { lease } = claimWorkerBinding(db, task, 1, env, select)!
  const setup = { sessionId: randomUUID(), model: 'hydrogen', thought: 'medium', providerVersion: '1.0' }
  const proof = { processId: randomUUID(), processGeneration: 1, modelCallMs: 12, contextTokens: 100 }
  startWorkerDelivery(db, lease, { ...setup, path: 'new' })
  recordWorkerQuiescence(db, lease, proof)
  completeTask(db, task, 'completed', now + 1, null, { text: 'done', attachments: [] })
  const revision = task.memoryRevision + 1
  importLegacyMemory(db, [{ key: 'user', content: 'New preference', revision, updatedAtMs: now + 1 }], revision)
  saveState(db, 'memory_revision', String(revision))
  admitTaskThreadMessage(db, first.taskThread.sessionId, { localId: 'follow', text: 'next' }, admit)
  const next = claimTask(db, primary, 'worker', epoch, now + 2)!
  expect(next.memoryRevision).toBe(revision)
  const warm = claimWorkerBinding(db, next, 1, { ...env, reportScope: next.id }, select)!.lease
  expect(warm.homeScope).toBe(lease.homeScope)
  startWorkerDelivery(db, warm, { ...setup, path: 'resume' })
  recordWorkerQuiescence(db, warm, proof)
  const cancel = beginCancellation(db, next.sessionId, next.id, next.generation, now + 3, 'redirect')!
  settleCancellation(db, cancel.task, now + 4, epoch, true)
  expect(db.prepare('SELECT status FROM session_bindings WHERE home_scope=?').get(warm.homeScope)?.status).toBe('ready')
  expect(exposedWorkerMemoryRevision(db, warm.homeScope)).toBe(revision)
  expect(committedWorkerMemoryRevision(db, warm.homeScope)).toBe(task.memoryRevision)
  if (forget) {
    forgetMemoryItem(db, 'u1', now + 5)
    expect(retireWorkerPrivacyBindings(db, 0)).toContain(warm.homeScope)
    expect(db.prepare('SELECT status FROM session_bindings WHERE home_scope=?').get(warm.homeScope)?.status).toBe('invalid')
    return
  }
  const successor = claimTask(db, primary, 'worker', epoch, now + 5)!
  const resumed = claimWorkerBinding(db, successor, 1, { ...env, reportScope: successor.id }, select)!.lease
  expect(resumed.homeScope).toBe(warm.homeScope)
  const watermark = committedWorkerMemoryRevision(db, resumed.homeScope)
  expect(watermark).toBe(task.memoryRevision)
  expect(workerMemoryAt(db, successor.memoryRevision, watermark)).toContainEqual(expect.objectContaining({ content: 'New preference' }))
})

it('fences a prepared cold prompt that contains a historical snapshot of a retired chain', () => {
  using db = openDatabase(':memory:')
  const primary = initializePrimary(db, now)
  const options = { now, redact: (text: string) => text, author: { kind: 'reviewer' as const } }
  commitMemoryEdits(db, [{ op: 'add', bucket: 'user', content: 'historical' }], { ...options, snapshotRevision: 1 })
  thread(db, primary)
  const task = claimTask(db, primary, 'worker', epoch, now)!
  const { lease } = claimWorkerBinding(db, task, 1, env, select)!
  recordWorkerMemoryTarget(db, lease, task.memoryRevision, 0, 0, true)
  commitMemoryEdits(db, [{ op: 'retire', bucket: 'user', targets: ['u1'] }], { ...options, snapshotRevision: task.memoryRevision })
  forgetMemoryItem(db, 'u1', now + 1)
  expect(exposedWorkerMemoryRevision(db, lease.homeScope)).toBe(0)
  expect(hasExternalForget(db, 0, lease.homeScope, Number.MAX_SAFE_INTEGER)).toBe(true)
  expect(hasExternalForget(db, 0, 'fresh-home', Number.MAX_SAFE_INTEGER)).toBe(false)
})

it('withdraws sealed reports and commits only a safe sidebar notice on final external forget', async () => {
  using db = openDatabase(':memory:')
  const primary = initializePrimary(db, now)
  const secret = randomUUID()
  commitMemoryEdits(db, [{ op: 'add', bucket: 'user', content: secret }], {
    now, snapshotRevision: 1, redact: s => s, author: { kind: 'reviewer' },
  })
  thread(db, primary)
  const task = claimTask(db, primary, 'worker', epoch, now)!
  const { lease } = claimWorkerBinding(db, task, 1, env, select)!
  recordWorkerMemoryTarget(db, lease, task.memoryRevision, 0, 0, true)
  startWorkerDelivery(db, lease, { sessionId: randomUUID(), model: 'neon', thought: 'medium', providerVersion: '1' })
  const dir = mkdtempSync(join(tmpdir(), 'private-report-'))
  try {
    const store = createAttachmentStore(db, dir)
    const report = await store.seal('report.md', Buffer.from(secret), 'text/markdown', {
      turnId: task.id, sessionId: task.sessionId, reportScope: task.id,
    })
    forgetMemoryItem(db, 'u1', now)
    const result = completeTask(db, task, 'completed', now + 1, null, { text: secret, attachments: [report] })
    expect(result?.task.executionStatus).toBe('interrupted_unknown')
    expect(result?.message?.attachments).toEqual([])
    expect(findTaskThread(db, task.sessionId)?.latestPreview).not.toContain(secret)
    expect(await store.read(report.id)).toBeUndefined()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('commits delivery for a completed Worker with an unresolved operation and gives the next task a fresh binding', () => {
  using db = openDatabase(':memory:')
  const primary = initializePrimary(db, now)
  const first = thread(db, primary)
  const task = claimTask(db, primary, 'worker', epoch, now + 1)!
  const { lease } = claimWorkerBinding(db, task, 1, env, select)!
  expect(startWorkerDelivery(db, lease, { sessionId: randomUUID(), model: 'hydrogen', thought: 'medium', providerVersion: '1.0' })).toBe(true)
  expect(recordWorkerQuiescence(db, lease, { processId: randomUUID(), processGeneration: 1, modelCallMs: now + 2, contextTokens: 100 })).toBe(true)
  expect(recordOperation(db, task, randomUUID(), null, 'dispatched_unknown', now + 2)).toBeDefined()
  const notice = '已发起的工具操作结果待核对'
  completeTask(db, task, 'completed', now + 3, notice, { text: '交付结果', attachments: [] })
  expect(db.prepare('SELECT state FROM session_deliveries WHERE id=?').get(lease.deliveryId)?.state).toBe('committed')
  expect(db.prepare('SELECT status, invalidation_reason FROM session_bindings WHERE home_scope=?').get(lease.homeScope))
    .toEqual({ status: 'invalid', invalidation_reason: 'worker_operation_unconfirmed' })
  expect(db.prepare('SELECT status, key_facts FROM worker_handoffs WHERE worker_turn_id=?').get(task.id))
    .toEqual({ status: 'completed', key_facts: `${notice}\n交付结果` })
  const follow = admitTaskThreadMessage(db, first.taskThread.sessionId, { localId: randomUUID(), text: 'next' }, admit)
  expect(follow.result).toBe('created')
  const next = claimTask(db, primary, 'worker', epoch, now + 4)!
  const successor = claimWorkerBinding(db, next, 1, { ...env, reportScope: randomUUID() }, select)!
  expect(successor.lease.chainId).toBe(lease.chainId)
  expect(successor.lease.homeScope).not.toBe(lease.homeScope)
})

it('gives independent main-line dispatches separate chains', () => {
  using db = openDatabase(':memory:')
  const primary = initializePrimary(db, now)
  const send = (text: string) => admitPrimaryMessage(db, primary, { localId: randomUUID(), text }, { ...admit, desktop: false, deterministic: false })
  const first = send('first independent request')
  const second = send('second independent request')
  if (first.result !== 'created' || second.result !== 'created') throw new Error('could not admit')
  transaction(db, () => {
    for (const { turn } of [first, second]) {
      expect(dispatchInTransaction(db, turn, randomUUID(), { dispatchKey: randomUUID(), title: 'Task', instruction: 'Run' }, now)).toBeDefined()
    }
  })
  expect(db.prepare('SELECT count(*) AS total FROM task_chains WHERE thread_session_id IS NULL').get()).toEqual({ total: 2 })
})

it('deduplicates scoped physical rows across PID and remains idempotent on snapshot redelivery', () => {
  using db = openDatabase(':memory:')
  const primary = initializePrimary(db, now)
  thread(db, primary)
  const task = claimTask(db, primary, 'worker', epoch, now + 1)!
  const { lease } = claimWorkerBinding(db, task, 1, env, select)!
  const usage: UsageAttempt = {
    id: randomUUID(), processId: randomUUID(), processGeneration: 1, acpSessionId: randomUUID(), homeScope: lease.homeScope,
    context: { role: 'worker', origin: 'primary_worker', turnId: task.id },
    startedAtMs: now, providerVersion: '1.0', negotiatedModel: 'hydrogen',
  }
  const rowid = Math.round(Math.random() * 1_000_000)
  const capture: UsageCapture = {
    capture: 'read', outcome: 'completed', expectedCalls: 1, basis: 'inclusive',
    acp: { input: 106, output: 3, read: 100, readConflict: false },
    calls: [{ rowid, callKey: 'single', model: 'hydrogen', inputTotal: 106, inputMiss: 6, cacheRead: 100, output: 3, pairStatus: 'known', evidence: 'both' }],
  }
  beginModelUsage(db, usage)
  expect(finishModelUsage(db, usage, capture)).toBe(false)
  expect(finishModelUsage(db, usage, capture)).toBe(false)
  const retry = { ...usage, id: randomUUID(), processId: randomUUID(), processGeneration: 2 }
  beginModelUsage(db, retry)
  expect(finishModelUsage(db, retry, capture)).toBe(true)
  expect(db.prepare('SELECT attempt_id,home_scope,gen_rowid FROM usage_calls').all()).toEqual([
    { attempt_id: usage.id, home_scope: lease.homeScope, gen_rowid: rowid },
  ])
  expect(db.prepare('SELECT capture FROM usage_attempts WHERE id=?').get(retry.id)).toEqual({ capture: 'ambiguous' })
  completeTask(db, task, 'completed', now + 3, null)
})

const binding: StoredBinding = {
  home_scope: randomUUID(), status: 'ready', version: 3, account_id: env.account, credential_fingerprint: env.credential, storage_backend: env.backend,
  cwd: env.cwd, project_identity: env.project, agy_session_id: randomUUID(), provider_version: '1.0', negotiated_model: 'hydrogen',
  thought_level: 'medium', report_scope: randomUUID(), tool_profile: env.profile, mcp_signature: env.mcp, environment_digest: env.digest,
  last_run_epoch: null, last_model_call_ms: now - 60 * 60_000, estimated_context_tokens: 199_900,
}
const limits = { idleMs: 60 * 60_000, contextTokens: 200_000 }
it.each([
  [{ account: randomUUID() }, 'worker_account_changed'], [{ credential: 'other' }, 'worker_account_changed'],
  [{ cwd: '/new-worktree' }, 'worker_directory_changed'], [{ project: 'new-inode' }, 'worker_directory_changed'],
  [{ reportScope: binding.report_scope! }, 'worker_report_scope_invalid'],
  [{ mcp: 'revoked' }, 'worker_permissions_changed'], [{ digest: 'attachments-policy-changed' }, 'worker_permissions_changed'],
])('rejects an incompatible saved scope for %j', (overrides, reason) => {
  expect(workerBindingMismatch(binding, { ...env, ...overrides }, now, limits, 100, true)).toBe(reason)
})
it('includes the time and context threshold boundaries', () => {
  expect(workerBindingMismatch(binding, env, now, limits, 100, true)).toBeUndefined()
  expect(workerBindingMismatch(binding, env, now + 1, limits, 100, true)).toBe('worker_idle_timeout')
  expect(workerBindingMismatch(binding, env, now, limits, 101, true)).toBe('worker_context_limit')
})

it('R13: workerBindingMismatch allows capability expansion and invalidates on tightened authorization', () => {
  const baseTools = toolCapabilityMap([
    { name: 'read_a', description: 'Read A' },
    { name: 'write_a', description: 'Write A' },
  ])
  const expandedTools = toolCapabilityMap([
    { name: 'read_a', description: 'Read A' },
    { name: 'write_a', description: 'Write A' },
    { name: 'list_a', description: 'List A' },
  ])
  const tightenedTools = toolCapabilityMap([{ name: 'read_a', description: 'Read A' }])
  const prevSig = formatMcpCapabilitySignature({
    v: 2, serverNames: {},
    connectors: { 'acc-1': { connectionId: 'conn-1', credentialVersion: 1, tools: baseTools } },
    recall: true,
  })
  const expandedSig = formatMcpCapabilitySignature({
    v: 2, serverNames: {},
    connectors: {
      'acc-1': { connectionId: 'conn-1', credentialVersion: 1, tools: expandedTools },
      'acc-2': { connectionId: 'conn-2', credentialVersion: 1, tools: toolCapabilityMap([{ name: 'read_b' }]) },
    },
    recall: true,
  })
  const tightenedSig = formatMcpCapabilitySignature({
    v: 2, serverNames: {},
    connectors: { 'acc-1': { connectionId: 'conn-1', credentialVersion: 1, tools: tightenedTools } },
    recall: true,
  })
  const old = JSON.parse(prevSig)
  for (const [prior, current] of [
    [{ ...old, v: 1 }, old], [{ ...old, handback: true }, old],
    [{ ...old, serverNames: { stable: 'account-a' } }, { ...old, serverNames: { stable: 'account-b' } }],
  ]) expect(workerBindingMismatch({ ...binding, mcp_signature: JSON.stringify(prior) }, { ...env, mcp: JSON.stringify(current) },
    now, limits, 100, true)).toBe('worker_permissions_changed')
  const structuredBinding: StoredBinding = { ...binding, mcp_signature: prevSig }
  expect(workerBindingMismatch(structuredBinding, { ...env, mcp: expandedSig }, now, limits, 100, true)).toBeUndefined()
  expect(workerBindingMismatch(structuredBinding, { ...env, mcp: tightenedSig }, now, limits, 100, true)).toBe('worker_permissions_changed')
})

it('migrates v20 to v21 cleanly, backfills last_run_epoch, enforces partial pending index, and fixes ensureTaskChain', () => withFile((path) => {
  let primary = ''
  let routerId = ''
  let originId = ''
  let workerId = ''
  let chainId = ''
  let homeScope = ''
  {
    using db = openDatabase(path, 20)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 20 })
    primary = initializePrimary(db, now)
    const msg = admitPrimaryMessage(db, primary, { localId: 'v20-msg', text: 'Run task' }, { ...admit, deterministic: false, desktop: false })
    if (msg.result !== 'created') throw new Error('expected created')
    originId = msg.message.id
    const router = claimTask(db, primary, 'router', epoch, now + 1001)!
    routerId = router.id
    insertRouterDecision(db, router, false, now + 1001)
    const worker = insertTask(db, {
      sessionId: primary, userMessageId: originId, parentTurnId: router.id, dispatchKey: 'dk-1',
      source: 'worker', title: 'Task', inputWatermarkSeq: router.inputWatermarkSeq, memoryRevision: router.memoryRevision,
      runEpoch: epoch, now: now + 1002,
    })
    workerId = worker.id
    db.prepare(`INSERT INTO worker_dispatches(dispatch_key,router_turn_id,request_key,origin_user_message_id,worker_turn_id,title,instruction,attachment_ids,input_watermark_seq,created_at_ms)
      VALUES ('dk-1',?,'dk-1',?,?,'Task','Run task','[]',?,?)`).run(routerId, originId, workerId, router.inputWatermarkSeq, now + 1002)
    db.prepare("INSERT INTO turn_inputs(turn_id,instruction,attachment_ids,desktop,allow_workbench_tools,allow_desktop,routing_mode) VALUES (?,'Run task','[]',0,0,0,'auto')").run(workerId)
    db.prepare("UPDATE router_decisions SET phase='committed', committed_action='dispatch_worker', target_turn_id=?, target_generation=1 WHERE router_turn_id=?")
      .run(workerId, routerId)
    const claimed = claimTask(db, primary, 'worker', epoch, now + 1003)!
    chainId = taskChainId(db, claimed.id)!
    const { lease } = claimWorkerBinding(db, claimed, 1, env, select)!
    homeScope = lease.homeScope
    startWorkerDelivery(db, lease, { sessionId: randomUUID(), model: 'hydrogen', thought: 'medium', providerVersion: '1.0' })
    recordWorkerQuiescence(db, lease, { processId: randomUUID(), processGeneration: 1, modelCallMs: now + 1004, contextTokens: 50 })
    completeTask(db, claimed, 'completed', now + 1005, null, { text: 'done', attachments: [] })
    const another = admitPrimaryMessage(db, primary, { localId: 'v20-check', text: 'Stop that' }, { ...admit, deterministic: false, desktop: false })
    if (another.result !== 'created') throw new Error('expected created')
    const r2 = claimTask(db, primary, 'router', epoch, now + 2002)!
    insertRouterDecision(db, r2, false, now + 2002)
    db.prepare(`
      INSERT INTO router_checks (router_turn_id, session_id, origin_id, generation, run_epoch, cause,
        call_id, digest, action, target_id, target_gen, instruction, clean_json, state, deadline_ms, updated_ms)
      VALUES (?, ?, ?, ?, ?, 'proposal', 'c', 'd', 'stop_worker', ?, 1, NULL, '{}', 'draining', ?, ?)
    `).run(r2.id, r2.sessionId, r2.userMessageId, r2.generation, r2.runEpoch, workerId, now + 5000, now + 2003)
    db.exec(`INSERT INTO steer_queue(id,target_turn_id,expected_generation,instruction,status,created_at_ms,updated_at_ms)
      VALUES ('sq-v20', '${workerId}', 1, 'old steer', 'consumed', ${now}, ${now})`)
  }
  checkLatestReopen(path, (db) => {
    expect(db.prepare('SELECT strict FROM pragma_table_list WHERE name = ?').get('worker_handbacks')).toEqual({ strict: 1 })
    expect(db.prepare('SELECT last_run_epoch FROM session_bindings WHERE home_scope = ?').get(homeScope)).toEqual({ last_run_epoch: epoch })
    expect(db.prepare('SELECT kind FROM steer_queue WHERE id = ?').get('sq-v20')).toEqual({ kind: 'steer' })
    expect(db.prepare('SELECT target_chain_id FROM worker_dispatches WHERE router_turn_id = ?').get(routerId)).toEqual({ target_chain_id: null })
  })
  using db = openDatabase(path)
  expect(() => openDatabase(path, 20)).toThrow('不支持的数据库版本')
  // Multiple committed/failed router_decisions for same origin are allowed, but two pending rows are rejected.
  const extraA = insertTask(db, {
    sessionId: primary, userMessageId: originId, source: 'router', title: 'R2',
    inputWatermarkSeq: 1, memoryRevision: 1, runEpoch: epoch, now: now + 3000,
  })
  const extraB = insertTask(db, {
    sessionId: primary, userMessageId: originId, source: 'router', title: 'R3',
    inputWatermarkSeq: 1, memoryRevision: 1, runEpoch: epoch, now: now + 3001,
  })
  insertRouterDecision(db, extraA, false, now + 3000)
  expect(() => insertRouterDecision(db, extraB, false, now + 3001)).toThrow(/UNIQUE/u)
  db.prepare("UPDATE router_decisions SET phase = 'committed', committed_action = 'direct_reply' WHERE router_turn_id = ?").run(extraA.id)
  insertRouterDecision(db, extraB, false, now + 3001)
  // ensureTaskChain returns existing chain idempotently and inherits via predecessor without steer_queue.
  const workerRow = db.prepare('SELECT id, session_id AS sessionId, source FROM turns WHERE id = ?').get(workerId) as { id: string; sessionId: string; source: 'worker' }
  expect(ensureTaskChain(db, workerRow)).toBe(chainId)
  const continued = insertTask(db, {
    sessionId: primary, userMessageId: originId, source: 'worker', title: 'Followup',
    inputWatermarkSeq: 1, memoryRevision: 1, runEpoch: epoch, now: now + 4000,
  })
  expect(ensureTaskChain(db, continued, workerId)).toBe(chainId)
  expect(taskChainId(db, continued.id)).toBe(chainId)
  const foreignSession = createSession(db, 'foreign', now + 4001)
  expect(() => ensureTaskChain(db, { id: continued.id, sessionId: foreignSession.id, source: 'worker' })).toThrow('task_chain_primary_mismatch')
}))

it('R10: gatewaySessionCache.prune() removes .hachimi-worker dirs and calls finishPurgedBinding so fresh instances do not re-purge', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hachimi-prune-r10-')))
  try {
    const workspace = join(dir, 'workspace')
    const dataDir = join(dir, 'data')
    mkdirSync(workspace, { recursive: true })
    mkdirSync(dataDir, { recursive: true })
    const dbPath = join(dir, 'cache.sqlite')
    using db = openDatabase(dbPath)
    const primary = initializePrimary(db, now)
    const first = thread(db, primary)
    const task = claimTask(db, primary, 'worker', epoch, now + 1)!
    const reportScope = randomUUID()
    const chainId = taskChainId(db, task.id)!
    const chainDir = join(workspace, '.hachimi-worker', chainId)
    const reportDir = join(workspace, '.hachimi-worker', reportScope)
    mkdirSync(chainDir, { recursive: true })
    mkdirSync(reportDir, { recursive: true })

    const opts = {
      ...gatewayOptions({ HACHIMI_ISOLATED: '1', HACHIMI_APNS_URL: 'http://127.0.0.1:1', HACHIMI_AUTH_TOKEN: 'tok', HACHIMI_WORKSPACE: workspace }),
      path: dbPath,
      dataDir,
      workerSessionCache: { idleMs: 1000, contextTokens: 200_000 },
    }
    const cache1 = await gatewaySessionCache(db, dataDir, opts)
    expect(cache1.maintenanceLimits).toMatchObject({ idleMs: 1000, autoCompactIdleMs: 0 })
    const id = await cache1.identity('local')
    const { lease } = claimWorkerBinding(db, task, 1, {
      account: id.account, credential: id.credential, backend: 'local', cwd: chainDir, project: null,
      reportScope, profile: 'scoped', mcp: 'tools', digest: 'policy',
    }, select)!
    startWorkerDelivery(db, lease, { sessionId: randomUUID(), model: 'hydrogen', thought: 'medium', providerVersion: '1.0' })
    recordWorkerQuiescence(db, lease, { processId: randomUUID(), processGeneration: 1, modelCallMs: Date.now() - 10_000, contextTokens: 50 })
    completeTask(db, task, 'completed', Date.now() - 10_000, null, { text: 'done', attachments: [] })
    expect(first.taskThread.sessionId).toBeTruthy()

    await cache1.prune()
    expect(existsSync(chainDir)).toBe(false)
    expect(existsSync(reportDir)).toBe(false)
    const row = db.prepare('SELECT purged_at_ms FROM session_bindings WHERE home_scope = ?').get(lease.homeScope) as { purged_at_ms: number | null }
    expect(row.purged_at_ms).toBeTypeOf('number')

    // A fresh gatewaySessionCache instance on the same DB must not re-purge already-purged scopes.
    const cache2 = await gatewaySessionCache(db, dataDir, opts)
    const purgeSpy = vi.spyOn(cache2.local, 'purge')
    await cache2.prune()
    expect(purgeSpy).not.toHaveBeenCalled()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('R8b: hasQueuedUserWorker ignores thread-blocked and chain-locked turns, and detects claimable turns', () => {
  using db = openDatabase(':memory:')
  const primary = initializePrimary(db, now)
  const first = thread(db, primary)
  const threadId = first.taskThread.sessionId
  expect(hasQueuedUserWorker(db, primary)).toBe(true)
  expect(hasQueuedUserWorker(db, primary, [threadId])).toBe(false)

  const running = claimTask(db, primary, 'worker', epoch, now + 1)!
  const follow = admitTaskThreadMessage(db, threadId, { localId: 'follow-1', text: 'queued behind active' }, admit)
  if (follow.result !== 'created') throw new Error('expected follow')
  // Active running turn in same thread blocks the queued follow-up.
  expect(hasQueuedUserWorker(db, primary)).toBe(false)
  expect(hasQueuedUserWorker(db, primary, [threadId])).toBe(false)

  // Complete first turn, but keep a busy/draining binding locking the chain.
  const chainId = taskChainId(db, running.id)!
  db.prepare(`INSERT INTO session_bindings(home_scope,chain_id,account_id,credential_fingerprint,storage_backend,cwd,tool_profile,mcp_signature,environment_digest,status,owner_turn_id,owner_generation,owner_epoch)
    VALUES (?,?,'acc','cred','local','/tmp','scoped','mcp','dig','draining',?,1,?)`).run(randomUUID(), chainId, running.id, epoch)
  completeTask(db, running, 'completed', now + 2, null, { text: 'done', attachments: [] })
  expect(hasQueuedUserWorker(db, primary)).toBe(false)

  // Unlocking the binding makes the follow-up claimable.
  db.prepare("UPDATE session_bindings SET status='ready',agy_session_id='agy-1',negotiated_model='hydrogen',owner_turn_id=NULL,owner_generation=NULL,owner_epoch=NULL WHERE chain_id=?").run(chainId)
  expect(hasQueuedUserWorker(db, primary)).toBe(true)
  expect(hasQueuedUserWorker(db, primary, [threadId])).toBe(false)

  // An independent deterministic primary worker turn is claimable even while the thread is busy.
  const independent = admitPrimaryMessage(db, primary, { localId: 'indep', text: 'independent' }, { ...admit, deterministic: true, desktop: false })
  if (independent.result !== 'created') throw new Error('expected created')
  expect(hasQueuedUserWorker(db, primary, [threadId])).toBe(true)
})

it('R10: retireWorkerBindings, invalidRouterScopes, and finishPurgedBinding handle unreferenced deletion and FK-safe purged_at_ms', () => {
  using db = openDatabase(':memory:')
  const primary = initializePrimary(db, now)
  // 1) Unreferenced invalid worker binding is deleted by finishPurgedBinding.
  const t1 = thread(db, primary)
  const task1 = claimTask(db, primary, 'worker', epoch, now + 1)!
  const chain1 = taskChainId(db, task1.id)!
  completeTask(db, task1, 'completed', now + 2, null, { text: 'done', attachments: [] })
  const scopeUnref = randomUUID()
  const report1 = randomUUID()
  db.prepare(`INSERT INTO session_bindings(home_scope,chain_id,account_id,credential_fingerprint,storage_backend,cwd,report_scope,agy_session_id,negotiated_model,tool_profile,mcp_signature,environment_digest,status,invalidation_reason,last_model_call_ms)
    VALUES (?,?, 'acc','cred','local',?, ?, 'agy-unref','hydrogen','scoped','mcp','dig','ready',NULL,?)`).run(scopeUnref, chain1, '/ws/.hachimi-worker/' + chain1, report1, now - 10_000)

  // 2) Invalid worker binding referenced by session_deliveries gets purged_at_ms instead of deletion.
  const msg2 = admitPrimaryMessage(db, primary, { localId: 'm2', text: 'run m2' }, { ...admit, deterministic: true, desktop: false })
  if (msg2.result !== 'created') throw new Error('expected m2')
  const task2 = claimTask(db, primary, 'worker', epoch, now + 3)!
  const { lease: lease2 } = claimWorkerBinding(db, task2, 1, env, select)!
  startWorkerDelivery(db, lease2, { sessionId: randomUUID(), model: 'hydrogen', thought: 'medium', providerVersion: '1.0' })
  recordWorkerQuiescence(db, lease2, { processId: randomUUID(), processGeneration: 1, modelCallMs: now - 10_000, contextTokens: 42 })
  completeTask(db, task2, 'completed', now + 4, null, { text: 'done2', attachments: [] })

  // 3) Invalid worker binding referenced ONLY by usage_calls (no deliveries) also falls back to purged_at_ms.
  const msg3 = admitPrimaryMessage(db, primary, { localId: 'm3', text: 'run m3' }, { ...admit, deterministic: true, desktop: false })
  if (msg3.result !== 'created') throw new Error('expected m3')
  const task3 = claimTask(db, primary, 'worker', epoch, now + 5)!
  const chain3 = taskChainId(db, task3.id)!
  completeTask(db, task3, 'completed', now + 6, null, { text: 'done3', attachments: [] })
  const scopeUsage = randomUUID()
  db.prepare(`INSERT INTO session_bindings(home_scope,chain_id,account_id,credential_fingerprint,storage_backend,cwd,report_scope,tool_profile,mcp_signature,environment_digest,status,invalidation_reason,last_model_call_ms)
    VALUES (?,?, 'acc','cred','socket',?, NULL, 'scoped','mcp','dig','invalid','idle_timeout',?)`).run(scopeUsage, chain3, '/ws/.hachimi-worker/' + chain3, now - 10_000)
  const usage: UsageAttempt = {
    id: randomUUID(), processId: randomUUID(), processGeneration: 1, acpSessionId: randomUUID(), homeScope: scopeUsage,
    context: { role: 'worker', origin: 'primary_worker', turnId: task3.id },
    startedAtMs: now, providerVersion: '1.0', negotiatedModel: 'hydrogen',
  }
  beginModelUsage(db, usage)
  finishModelUsage(db, usage, {
    capture: 'read', outcome: 'completed', expectedCalls: 1, basis: 'inclusive',
    acp: { input: 10, output: 2, read: 5, readConflict: false },
    calls: [{ rowid: 99, callKey: 'c1', model: 'hydrogen', inputTotal: 10, inputMiss: 5, cacheRead: 5, output: 2, pairStatus: 'known', evidence: 'both' }],
  })

  // 4) Router bindings: unreferenced vs referenced by session_deliveries.
  db.prepare('INSERT INTO router_sessions(primary_session_id) VALUES (?)').run(primary)
  const routerUnref = randomUUID()
  const routerRef = randomUUID()
  db.prepare(`INSERT INTO session_bindings(home_scope,router_id,account_id,credential_fingerprint,storage_backend,cwd,tool_profile,mcp_signature,environment_digest,status,invalidation_reason)
    VALUES (?,?, 'acc','cred','local','/ws','router_coord','mcp','dig','invalid','router_idle_timeout')`).run(routerUnref, primary)
  db.prepare(`INSERT INTO session_bindings(home_scope,router_id,account_id,credential_fingerprint,storage_backend,cwd,tool_profile,mcp_signature,environment_digest,status,invalidation_reason)
    VALUES (?,?, 'acc','cred','socket','/ws','router_coord','mcp','dig','invalid','router_idle_timeout')`).run(routerRef, primary)
  db.prepare(`INSERT INTO session_deliveries(id,home_scope,turn_id,generation,attempt_no,run_epoch,fence,origin_message_id,members_json,target_json,state)
    VALUES (?,?,?,?,2,?,1,?,'[]','{}','committed')`).run(randomUUID(), routerRef, t1.turn.id, 1, epoch, t1.message.id)

  const maintenanceEpoch = randomUUID()
  db.prepare('UPDATE session_bindings SET auto_compact_epoch=? WHERE home_scope=?').run(maintenanceEpoch, scopeUnref)
  expect(retireWorkerBindings(db, now - 1000).map(row => row.homeScope)).not.toContain(scopeUnref)
  db.prepare('UPDATE session_bindings SET auto_compact_epoch=NULL WHERE auto_compact_epoch=?').run(maintenanceEpoch)
  const retired = retireWorkerBindings(db, now - 1000)
  const chain2 = taskChainId(db, task2.id)!
  expect(retired).toEqual(expect.arrayContaining([
    { homeScope: scopeUnref, backend: 'local', reportScope: report1, cwd: '/ws/.hachimi-worker/' + chain1, chainId: chain1, invalidationReason: 'idle_timeout' },
    { homeScope: lease2.homeScope, backend: 'local', reportScope: env.reportScope, cwd: env.cwd, chainId: chain2, invalidationReason: 'idle_timeout' },
    { homeScope: scopeUsage, backend: 'socket', reportScope: null, cwd: '/ws/.hachimi-worker/' + chain3, chainId: chain3, invalidationReason: 'idle_timeout' },
  ]))
  expect(invalidRouterScopes(db)).toEqual(expect.arrayContaining([
    { homeScope: routerUnref, backend: 'local' },
    { homeScope: routerRef, backend: 'socket' },
  ]))

  expect(finishPurgedBinding(db, scopeUnref, now)).toBe(false)
  db.exec("UPDATE session_bindings SET workdir_purged_at_ms=1 WHERE chain_id IS NOT NULL")
  expect(finishPurgedBinding(db, scopeUnref, now)).toBe(false)
  db.exec("UPDATE session_bindings SET home_purged_at_ms=1 WHERE chain_id IS NOT NULL")
  expect(finishPurgedBinding(db, scopeUnref, now + 100)).toBe(true)
  expect(db.prepare('SELECT 1 FROM session_bindings WHERE home_scope = ?').get(scopeUnref)).toBeUndefined()

  expect(finishPurgedBinding(db, lease2.homeScope, now + 101)).toBe(true)
  expect(db.prepare('SELECT purged_at_ms FROM session_bindings WHERE home_scope = ?').get(lease2.homeScope))
    .toEqual({ purged_at_ms: now + 101 })

  expect(finishPurgedBinding(db, scopeUsage, now + 102)).toBe(true)
  expect(db.prepare('SELECT purged_at_ms FROM session_bindings WHERE home_scope = ?').get(scopeUsage))
    .toEqual({ purged_at_ms: now + 102 })
  // Idempotent on repeat calls.
  expect(finishPurgedBinding(db, scopeUsage, now + 200)).toBe(false)
  expect(db.prepare('SELECT purged_at_ms FROM session_bindings WHERE home_scope = ?').get(scopeUsage))
    .toEqual({ purged_at_ms: now + 102 })

  expect(finishPurgedBinding(db, routerUnref, now + 103)).toBe(true)
  expect(db.prepare('SELECT 1 FROM session_bindings WHERE home_scope = ?').get(routerUnref)).toBeUndefined()
  expect(finishPurgedBinding(db, routerRef, now + 104)).toBe(true)
  expect(db.prepare('SELECT purged_at_ms FROM session_bindings WHERE home_scope = ?').get(routerRef))
    .toEqual({ purged_at_ms: now + 104 })

  // Subsequent prunes skip already-purged bindings.
  expect(retireWorkerBindings(db, now)).toEqual([])
  expect(invalidRouterScopes(db)).toEqual([])
})

it('R10: removeWorkerReportDir safely removes scoped dirs, rejects traversal, and cleans up non-chain worker turns', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hachimi-report-dir-test-'))
  try {
    const workspace = join(root, 'ws')
    const outside = join(root, 'outside')
    mkdirSync(join(workspace, '.hachimi-worker'), { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'keep.txt'), 'safe')

    const validScope = randomUUID()
    const targetDir = join(workspace, '.hachimi-worker', validScope)
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(join(targetDir, 'temp.txt'), 'bye')

    for (const bad of [null, undefined, '', '.', '..', '../outside', 'a/b', 'a\\b', 'bad.scope', 'bad scope']) {
      await removeWorkerReportDir(workspace, bad)
    }
    expect(existsSync(outside)).toBe(true)
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true)
    expect(existsSync(targetDir)).toBe(true)

    await removeWorkerReportDir(workspace, validScope)
    expect(existsSync(targetDir)).toBe(false)

    // Symlinked .hachimi-worker must not be followed.
    const symlinkWs = join(root, 'sym-ws')
    mkdirSync(symlinkWs, { recursive: true })
    symlinkSync(outside, join(symlinkWs, '.hachimi-worker'))
    mkdirSync(join(outside, validScope), { recursive: true })
    await expect(removeWorkerReportDir(symlinkWs, validScope)).rejects.toThrow('worker_directory_invalid')
    expect(existsSync(join(outside, validScope))).toBe(true)

    // Non-chain nativeScoped turn cleans up .hachimi-worker/<reportScope> when finished.
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, now)
    const routines = createRoutineScheduler(db, primary, epoch, { admitted() {}, changed() {} })
    const routine = routines.create({ name: 'cleanup-check', prompt: 'run check', expression: '0 9 * * *', timeZone: 'UTC' })
    routines.runNow(routine.id, 'cleanup-once')
    const routineTask = claimTask(db, primary, 'background', epoch, now + 1)!

    const events = createGatewayEvents()
    const controller = new AbortController()
    const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), controller.signal, 60_000, () => {})
    try {
      let observedCwd = ''
      const gate = Promise.withResolvers<void>()
      const cache = await gatewaySessionCache(db, root, { path: ':memory:', token: 'test', launch: { cwd: workspace, executable: process.execPath, args: [] } })
      const worker = createPrimaryWorker({
        db, events, permissions, workspace, fake: false, desktopAutomationEnabled: false, scopedReports: true,
        attachments: createAttachmentStore(db, workspace), sessionCache: cache,
        modelRouter: new AdaptiveModelRouter(db),
        executor: {
          sessionCacheBackend: 'local',
          async execute(turn) {
            observedCwd = turn.cwd ?? ''
            expect(observedCwd).not.toBe('')
            expect(existsSync(observedCwd)).toBe(true)
            turn.onIsolated?.(gate.promise)
            return 'interrupted_unknown'
          },
          async close() {},
        },
      })
      const res = await worker.execute(routineTask, controller.signal, { drained: true })
      expect(res.status).toBe('interrupted_unknown')
      const clearing = cache.reset('key_loss')
      expect(existsSync(observedCwd)).toBe(true)
      gate.resolve()
      await clearing
      expect(observedCwd).toBe(join(realpathSync(workspace), '.hachimi-worker', routineTask.id))
      await expect.poll(() => existsSync(observedCwd)).toBe(false)

      // Also verify prepareWorkerAttempt returns cleanup() which is a no-op for chain workers.
      const msg = admitPrimaryMessage(db, primary, { localId: 'chain-keep', text: 'chain task' }, { ...admit, deterministic: true, desktop: false })
      if (msg.result !== 'created') throw new Error('expected created')
      const chainTask = claimTask(db, primary, 'worker', epoch, now + 2)!
      const chainId = taskChainId(db, chainTask.id)!
      const envObj = await prepareWorkerAttempt({
        db, events, permissions, workspace, fake: false, desktopAutomationEnabled: false, scopedReports: true,
        attachments: createAttachmentStore(db, workspace),
        modelRouter: new AdaptiveModelRouter(db),
        sessionCache: await gatewaySessionCache(db, root, {
          path: ':memory:', token: 'test', launch: { cwd: workspace, executable: process.execPath, args: [] },
        }),
        executor: { sessionCacheBackend: 'local', async execute() { return 'completed' }, async close() {} },
      }, chainTask, controller.signal, 1)
      if ('error' in envObj) throw new Error('unexpected error')
      expect(envObj.chainId).toBe(chainId)
      expect(existsSync(envObj.cwd)).toBe(true)
      await envObj.cleanup()
      expect(existsSync(envObj.cwd)).toBe(true)
    } finally {
      controller.abort()
      permissions.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('R10: prune() removes .hachimi-worker/<chainId> only on retirement/privacy/reset with no active turns or live bindings', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hachimi-prune-chain-guard-')))
  try {
    const workspace = join(dir, 'workspace')
    const dataDir = join(dir, 'data')
    mkdirSync(workspace, { recursive: true })
    mkdirSync(dataDir, { recursive: true })
    const dbPath = join(dir, 'cache.sqlite')
    using db = openDatabase(dbPath)
    const primary = initializePrimary(db, now)
    const opts = {
      ...gatewayOptions({ HACHIMI_ISOLATED: '1', HACHIMI_APNS_URL: 'http://127.0.0.1:1', HACHIMI_AUTH_TOKEN: 'tok', HACHIMI_WORKSPACE: workspace }),
      path: dbPath,
      dataDir,
      workerSessionCache: { idleMs: 60_000, contextTokens: 200_000 },
    }
    const cache = await gatewaySessionCache(db, dataDir, opts)
    const id = await cache.identity('local')

    const makeChain = (localId: string, reason: string, options?: { keepActiveTurn?: boolean; addReadyBinding?: boolean }) => {
      const msg = admitPrimaryMessage(db, primary, { localId, text: localId }, { ...admit, deterministic: true, desktop: false })
      if (msg.result !== 'created') throw new Error('expected created')
      const task = claimTask(db, primary, 'worker', epoch, now + 1)!
      const chainId = taskChainId(db, task.id)!
      const chainDir = join(workspace, '.hachimi-worker', chainId)
      const reportScope = randomUUID()
      const reportDir = join(workspace, '.hachimi-worker', reportScope)
      mkdirSync(chainDir, { recursive: true })
      mkdirSync(reportDir, { recursive: true })
      const scope = randomUUID()
      db.prepare(`
        INSERT INTO session_bindings(home_scope,chain_id,account_id,credential_fingerprint,storage_backend,cwd,report_scope,tool_profile,mcp_signature,environment_digest,status,invalidation_reason,last_model_call_ms)
        VALUES (?,?,?,?, 'local', ?, ?, 'scoped', 'mcp', 'dig', 'invalid', ?, ?)
      `).run(scope, chainId, id.account, id.credential, chainDir, reportScope, reason, Date.now())
      if (!options?.keepActiveTurn) {
        completeTask(db, task, 'completed', now + 2, null, { text: 'done', attachments: [] })
      }
      if (options?.addReadyBinding) {
        db.prepare(`
          INSERT INTO session_bindings(home_scope,chain_id,account_id,credential_fingerprint,storage_backend,cwd,report_scope,agy_session_id,negotiated_model,tool_profile,mcp_signature,environment_digest,status,last_model_call_ms)
          VALUES (?,?,?,?, 'local', ?, NULL, 'agy-live', 'hydrogen', 'scoped', 'mcp', 'dig', 'ready', ?)
        `).run(randomUUID(), chainId, id.account, id.credential, chainDir, Date.now())
      }
      return { chainId, chainDir, reportDir, scope, task }
    }

    // 1) worker_identity_unverified preserves .hachimi-worker/<chainId>, deletes distinct reportScope, and marks purged_at_ms.
    const unverified = makeChain('unverified-chain', 'worker_identity_unverified')
    expect(canRemoveChainWorkdir(db, unverified.chainId)).toBe(true)

    // 2) worker_idle_timeout with a live (ready) binding on the chain preserves .hachimi-worker/<chainId>.
    const liveBindingChain = makeChain('live-binding-chain', 'worker_idle_timeout', { addReadyBinding: true })
    expect(canRemoveChainWorkdir(db, liveBindingChain.chainId)).toBe(false)

    // 3) worker_idle_timeout and worker_privacy_changed with no active turns or live bindings remove .hachimi-worker/<chainId>.
    const idleChain = makeChain('idle-chain', 'worker_idle_timeout')
    const privacyChain = makeChain('privacy-chain', 'worker_privacy_changed')
    expect(canRemoveChainWorkdir(db, idleChain.chainId)).toBe(true)
    expect(canRemoveChainWorkdir(db, privacyChain.chainId)).toBe(true)
    expect(canRemoveChainWorkdir(db, null)).toBe(false)

    // 4) worker_idle_timeout with an active (running) turn on the chain preserves .hachimi-worker/<chainId>.
    const activeTurnChain = makeChain('active-turn-chain', 'worker_idle_timeout', { keepActiveTurn: true })
    expect(canRemoveChainWorkdir(db, activeTurnChain.chainId)).toBe(false)

    await cache.prune()

    expect(existsSync(unverified.chainDir)).toBe(true)
    expect(existsSync(unverified.reportDir)).toBe(false)
    expect(db.prepare('SELECT 1 FROM session_bindings WHERE home_scope = ?').get(unverified.scope)).toBeUndefined()

    expect(existsSync(activeTurnChain.chainDir)).toBe(true)
    expect(existsSync(liveBindingChain.chainDir)).toBe(true)

    expect(existsSync(idleChain.chainDir)).toBe(false)
    expect(existsSync(idleChain.reportDir)).toBe(false)
    expect(existsSync(privacyChain.chainDir)).toBe(false)
    expect(existsSync(privacyChain.reportDir)).toBe(false)

    // Finish active turn and verify clear() cleans all invalidated worker dirs on account reset / key loss,
    // including chain dirs retained from earlier ordinary prunes.
    completeTask(db, activeTurnChain.task, 'completed', now + 3, null, { text: 'done', attachments: [] })
    await cache.reset('key_loss')
    expect(existsSync(liveBindingChain.chainDir)).toBe(false)
    expect(existsSync(unverified.chainDir)).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('P1-5: sweeps retained chain dirs on full account/key reset and leaves failed deletions unpurged for retry', async () => {
  if (process.getuid?.() === 0) return
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hachimi-p1-5-')))
  const lockedDirs: string[] = []
  try {
    const workspace = join(dir, 'workspace')
    const dataDir = join(dir, 'data')
    mkdirSync(workspace, { recursive: true })
    mkdirSync(dataDir, { recursive: true })
    const dbPath = join(dir, 'cache.sqlite')
    using db = openDatabase(dbPath)
    const primary = initializePrimary(db, now)
    const opts = {
      ...gatewayOptions({ HACHIMI_ISOLATED: '1', HACHIMI_APNS_URL: 'http://127.0.0.1:1', HACHIMI_AUTH_TOKEN: 'tok', HACHIMI_WORKSPACE: workspace }),
      path: dbPath,
      dataDir,
      workerSessionCache: { idleMs: 1000, contextTokens: 200_000 },
    }
    const cache = await gatewaySessionCache(db, dataDir, opts)
    const id = await cache.identity('local')

    // (i) A chain binding referenced by session_deliveries and invalidated with worker_identity_unverified
    // has purged_at_ms set on ordinary prune while retaining .hachimi-worker/<chainId>,
    // then full account reset sweeps the retained directory.
    const m1 = admitPrimaryMessage(db, primary, { localId: 'p15-retained', text: 'retained' }, { ...admit, deterministic: true, desktop: false })
    if (m1.result !== 'created') throw new Error('expected created')
    const t1 = claimTask(db, primary, 'worker', epoch, now + 1)!
    const chain1 = taskChainId(db, t1.id)!
    const chain1Dir = join(workspace, '.hachimi-worker', chain1)
    mkdirSync(chain1Dir, { recursive: true })
    writeFileSync(join(chain1Dir, 'old-account.txt'), 'secret')
    const scope1 = randomUUID()
    db.prepare(`
      INSERT INTO session_bindings(home_scope,chain_id,account_id,credential_fingerprint,storage_backend,cwd,report_scope,tool_profile,mcp_signature,environment_digest,status,invalidation_reason,last_model_call_ms)
      VALUES (?,?,?,?, 'local', ?, NULL, 'scoped', 'mcp', 'dig', 'invalid', 'worker_identity_unverified', ?)
    `).run(scope1, chain1, id.account, id.credential, chain1Dir, Date.now() - 10_000)
    db.prepare(`
      INSERT INTO session_deliveries(id,home_scope,turn_id,generation,attempt_no,run_epoch,fence,origin_message_id,members_json,target_json,state)
      VALUES (?,?,?,?,1,?,1,?,'[]','{}','committed')
    `).run(randomUUID(), scope1, t1.id, 1, epoch, m1.message.id)
    completeTask(db, t1, 'completed', now + 2, null, { text: 'done', attachments: [] })

    await cache.prune()
    expect(existsSync(chain1Dir)).toBe(true)
    expect((db.prepare('SELECT purged_at_ms FROM session_bindings WHERE home_scope = ?').get(scope1) as { purged_at_ms: number | null }).purged_at_ms)
      .toBeTypeOf('number')

    await cache.reset('agy_auth_changed')
    expect(existsSync(chain1Dir)).toBe(false)

    // (ii) Transient workdir deletion failure leaves binding unpurged during prune(), so subsequent prune() retries and succeeds.
    const m2 = admitPrimaryMessage(db, primary, { localId: 'p15-retry', text: 'retry' }, { ...admit, deterministic: true, desktop: false })
    if (m2.result !== 'created') throw new Error('expected created')
    const t2 = claimTask(db, primary, 'worker', epoch, now + 3)!
    const chain2 = taskChainId(db, t2.id)!
    const chain2Dir = join(workspace, '.hachimi-worker', chain2)
    mkdirSync(chain2Dir, { recursive: true })
    writeFileSync(join(chain2Dir, 'locked.txt'), 'locked')
    const scope2 = randomUUID()
    db.prepare(`
      INSERT INTO session_bindings(home_scope,chain_id,account_id,credential_fingerprint,storage_backend,cwd,report_scope,tool_profile,mcp_signature,environment_digest,status,invalidation_reason,last_model_call_ms)
      VALUES (?,?,?,?, 'local', ?, NULL, 'scoped', 'mcp', 'dig', 'invalid', 'worker_idle_timeout', ?)
    `).run(scope2, chain2, id.account, id.credential, chain2Dir, Date.now() - 10_000)
    db.prepare(`
      INSERT INTO session_deliveries(id,home_scope,turn_id,generation,attempt_no,run_epoch,fence,origin_message_id,members_json,target_json,state)
      VALUES (?,?,?,?,1,?,1,?,'[]','{}','committed')
    `).run(randomUUID(), scope2, t2.id, 1, epoch, m2.message.id)
    completeTask(db, t2, 'completed', now + 4, null, { text: 'done', attachments: [] })

    chmodSync(chain2Dir, 0o555)
    lockedDirs.push(chain2Dir)

    await cache.prune()
    expect(existsSync(chain2Dir)).toBe(true)
    expect(db.prepare('SELECT purged_at_ms FROM session_bindings WHERE home_scope = ?').get(scope2)).toEqual({ purged_at_ms: null })

    chmodSync(chain2Dir, 0o700)
    await cache.prune()
    expect(existsSync(chain2Dir)).toBe(false)
    expect((db.prepare('SELECT purged_at_ms FROM session_bindings WHERE home_scope = ?').get(scope2) as { purged_at_ms: number | null }).purged_at_ms)
      .toBeTypeOf('number')

    // (iii) Transient deletion failure during full reset rejects and retains the binding unpurged until retry succeeds.
    const m3 = admitPrimaryMessage(db, primary, { localId: 'p15-reset-retry', text: 'reset-retry' }, { ...admit, deterministic: true, desktop: false })
    if (m3.result !== 'created') throw new Error('expected created')
    const t3 = claimTask(db, primary, 'worker', epoch, now + 5)!
    const chain3 = taskChainId(db, t3.id)!
    const chain3Dir = join(workspace, '.hachimi-worker', chain3)
    mkdirSync(chain3Dir, { recursive: true })
    writeFileSync(join(chain3Dir, 'stale.txt'), 'stale')
    const scope3 = randomUUID()
    db.prepare(`
      INSERT INTO session_bindings(home_scope,chain_id,account_id,credential_fingerprint,storage_backend,cwd,report_scope,agy_session_id,negotiated_model,tool_profile,mcp_signature,environment_digest,status,last_model_call_ms)
      VALUES (?,?,?,?, 'local', ?, NULL, 'agy-3', 'hydrogen', 'scoped', 'mcp', 'dig', 'ready', ?)
    `).run(scope3, chain3, id.account, id.credential, chain3Dir, Date.now())
    db.prepare(`
      INSERT INTO session_deliveries(id,home_scope,turn_id,generation,attempt_no,run_epoch,fence,origin_message_id,members_json,target_json,state)
      VALUES (?,?,?,?,1,?,1,?,'[]','{}','committed')
    `).run(randomUUID(), scope3, t3.id, 1, epoch, m3.message.id)
    completeTask(db, t3, 'completed', now + 6, null, { text: 'done', attachments: [] })

    chmodSync(chain3Dir, 0o555)
    lockedDirs.push(chain3Dir)

    await expect(cache.reset('key_loss')).rejects.toThrow()
    expect(existsSync(chain3Dir)).toBe(true)
    expect(db.prepare('SELECT purged_at_ms FROM session_bindings WHERE home_scope = ?').get(scope3)).toEqual({ purged_at_ms: null })

    chmodSync(chain3Dir, 0o700)
    await cache.reset('key_loss')
    expect(existsSync(chain3Dir)).toBe(false)
    expect((db.prepare('SELECT purged_at_ms FROM session_bindings WHERE home_scope = ?').get(scope3) as { purged_at_ms: number | null }).purged_at_ms)
      .toBeTypeOf('number')
  } finally {
    for (const locked of lockedDirs) {
      if (existsSync(locked)) chmodSync(locked, 0o700)
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

it('P0-2: updates session_bindings.mcp_signature on reuse so A -> A+B -> A detects B revocation', () => {
  using db = openDatabase(':memory:')
  const primary = initializePrimary(db, now)
  const sigA = formatMcpCapabilitySignature({
    v: 2, serverNames: {},
    connectors: { 'acc-a': { connectionId: 'conn-a', credentialVersion: 1, tools: toolCapabilityMap([{ name: 'read_a' }]) } },
  })
  const sigAB = formatMcpCapabilitySignature({
    v: 2, serverNames: {},
    connectors: {
      'acc-a': { connectionId: 'conn-a', credentialVersion: 1, tools: toolCapabilityMap([{ name: 'read_a' }]) },
      'acc-b': { connectionId: 'conn-b', credentialVersion: 1, tools: toolCapabilityMap([{ name: 'read_b' }]) },
    },
  })

  const admitChainTurn = (localId: string, chainId?: string) => {
    const res = admitPrimaryMessage(db, primary, { localId, text: localId }, { ...admit, deterministic: true, desktop: false })
    if (res.result !== 'created') throw new Error('expected created')
    const claimed = claimTask(db, primary, 'worker', epoch, now + 1)!
    if (chainId) db.prepare('UPDATE task_chain_turns SET chain_id = ? WHERE turn_id = ?').run(chainId, claimed.id)
    return claimed
  }

  // Turn 1: A -> creates binding with sigA.
  const t1 = admitChainTurn('turn-1-a')
  const chainId = taskChainId(db, t1.id)!
  const env1 = { ...env, reportScope: t1.id, mcp: sigA }
  const c1 = claimWorkerBinding(db, t1, 1, env1, {
    inputDigest: 'd'.repeat(64),
    accept: (prev) => workerBindingMismatch(prev, env1, now + 10, limits, 100, true),
  })!
  const home1 = c1.lease.homeScope
  startWorkerDelivery(db, c1.lease, { sessionId: 'agy-1', model: 'hydrogen', thought: 'medium', providerVersion: '1.0' })
  recordWorkerQuiescence(db, c1.lease, { processId: 'p1', processGeneration: 1, modelCallMs: now + 11, contextTokens: 100 })
  completeTask(db, t1, 'completed', now + 12, null, { text: 't1 done', attachments: [] })

  // Turn 2: A+B -> expands permissions, reuses home1, and MUST persist sigAB on session_bindings.
  const t2 = admitChainTurn('turn-2-ab', chainId)
  const env2 = { ...env, reportScope: t2.id, mcp: sigAB }
  const c2 = claimWorkerBinding(db, t2, 1, env2, {
    inputDigest: 'e'.repeat(64),
    accept: (prev) => workerBindingMismatch(prev, env2, now + 20, limits, 100, true),
  })!
  expect(c2.lease.homeScope).toBe(home1)
  expect(c2.invalidated).toBeUndefined()
  expect(db.prepare('SELECT mcp_signature FROM session_bindings WHERE home_scope = ?').get(home1)).toEqual({ mcp_signature: sigAB })
  startWorkerDelivery(db, c2.lease, { sessionId: 'agy-1', model: 'hydrogen', thought: 'medium', providerVersion: '1.0' })
  recordWorkerQuiescence(db, c2.lease, { processId: 'p2', processGeneration: 2, modelCallMs: now + 21, contextTokens: 200 })
  completeTask(db, t2, 'completed', now + 22, null, { text: 't2 done', attachments: [] })

  // Turn 3: A -> revokes B relative to persisted sigAB -> invalidates home1 and allocates fresh home_scope.
  const t3 = admitChainTurn('turn-3-a', chainId)
  const env3 = { ...env, reportScope: t3.id, mcp: sigA }
  const c3 = claimWorkerBinding(db, t3, 1, env3, {
    inputDigest: 'f'.repeat(64),
    accept: (prev) => workerBindingMismatch(prev, env3, now + 30, limits, 100, true),
  })!
  expect(c3.invalidated).toBe(home1)
  expect(c3.lease.homeScope).not.toBe(home1)
  expect(db.prepare('SELECT status, invalidation_reason FROM session_bindings WHERE home_scope = ?').get(home1))
    .toEqual({ status: 'invalid', invalidation_reason: 'worker_permissions_changed' })
  expect(db.prepare('SELECT mcp_signature FROM session_bindings WHERE home_scope = ?').get(c3.lease.homeScope))
    .toEqual({ mcp_signature: sigA })
})

it('clears a forgotten first attempt before a queued worker starts and independently retries HOME after reopening', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'forgotten-chain-')))
  const path = join(root, 'cache.sqlite')
  try {
    const opts = { path, token: 'test', launch: { cwd: root, executable: process.execPath, args: [] } }
    const setup = (() => {
      using db = openDatabase(path)
      const primary = initializePrimary(db, now)
      const first = thread(db, primary)
      const task = claimTask(db, primary, 'worker', epoch, now)!
      const queued = admitTaskThreadMessage(db, first.taskThread.sessionId, { localId: 'next', text: 'new attempt' }, admit)
      expect(queued.result).toBe('created')
      const { lease } = claimWorkerBinding(db, task, 1, { ...env, reportScope: task.id }, select)!
      const chainDir = join(root, '.hachimi-worker', lease.chainId)
      const attemptDir = join(root, '.hachimi-worker', task.id)
      const reportDir = join(root, 'reports', task.id)
      for (const dir of [chainDir, attemptDir, reportDir]) {
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'old.md'), 'forgotten')
      }
      retireWorkerPrivacyBindings(db)
      expect(db.prepare('SELECT status,invalidation_reason FROM session_bindings').get())
        .toEqual({ status: 'busy', invalidation_reason: null })
      expect(startWorkerDelivery(db, lease, { sessionId: randomUUID(), model: 'hydrogen', thought: 'medium', providerVersion: '1.0' })).toBe(true)
      retireWorkerPrivacyBindings(db)
      expect(db.prepare('SELECT status,invalidation_reason FROM session_bindings').get())
        .toEqual({ status: 'draining', invalidation_reason: 'memory_forgotten' })
      beginCancellation(db, task.sessionId, task.id, task.generation, now + 1)
      settleCancellation(db, task, now + 2, epoch, true)
      return { primary, lease, chainDir, attemptDir, reportDir }
    })()
    using db = openDatabase(path)
    const { primary, lease, chainDir, attemptDir, reportDir } = setup
    const cache = await gatewaySessionCache(db, root, opts)
    const home = vi.spyOn(cache.local, 'purge').mockRejectedValueOnce(new Error('inventory unavailable'))
    const next = claimTask(db, primary, 'worker', epoch, now + 3)!
    const events = createGatewayEvents()
    const signal = new AbortController().signal
    const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), signal, 60_000, () => {})
    try {
      const [prepared] = await Promise.all([prepareWorkerAttempt({
        db, permissions, events, workspace: root, fake: true, scopedReports: true, desktopAutomationEnabled: false,
        sessionCache: cache, attachments: createAttachmentStore(db, root), modelRouter: new AdaptiveModelRouter(db),
        executor: { sessionCacheBackend: 'local', async execute() { return 'completed' }, async close() {} },
      }, next, signal, 1), cache.prune()])
      expect(prepared.cwd).toBe(chainDir)
      expect(existsSync(join(chainDir, 'old.md'))).toBe(false)
      expect(existsSync(attemptDir)).toBe(false)
      expect(existsSync(join(reportDir, 'old.md'))).toBe(true)
      writeFileSync(join(chainDir, 'new.md'), 'new attempt')
      const receipt = () => db.prepare('SELECT invalidation_reason,home_purged_at_ms,workdir_purged_at_ms,purged_at_ms FROM session_bindings WHERE home_scope=?').get(lease.homeScope)
      expect(receipt()).toMatchObject({ invalidation_reason: 'memory_forgotten', home_purged_at_ms: null, workdir_purged_at_ms: expect.any(Number), purged_at_ms: null })
      expect(home).toHaveBeenCalledWith(lease.homeScope)
      await cache.prune()
      expect(receipt()).toMatchObject({ home_purged_at_ms: expect.any(Number), purged_at_ms: expect.any(Number) })
      expect(existsSync(join(chainDir, 'new.md'))).toBe(true)
    } finally { permissions.close() }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('preserves wait_for MCP tool capability digest for existing worker Prompt Cache stability', () => {
  const baselineWaitForDigest = 'a4121e6915ffb44320acdbc0e09e04bd929fcc3c98838d56a2d1dc3c14eb0e70'
  const currentWorkbench = toolCapabilityMap([createWaitTool().definition])
  expect(currentWorkbench.wait_for).toBe(baselineWaitForDigest)
  const previousSig = formatMcpCapabilitySignature({
    v: 2, connectors: {}, serverNames: { hachimi_workbench: 'workbench' },
    workbench: { wait_for: baselineWaitForDigest },
  })
  const currentSig = formatMcpCapabilitySignature({
    v: 2, connectors: {}, serverNames: { hachimi_workbench: 'workbench' },
    workbench: currentWorkbench,
  })
  expect(mcpAuthorizationTightened(previousSig, currentSig)).toBe(false)
})
