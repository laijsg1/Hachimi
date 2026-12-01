import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { openDatabase, transaction } from '../src/db/database.ts'
import { admitTaskThreadMessage, createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { claimTask, completeTask, insertTask } from '../src/db/primary-tasks.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { beginCancellation, settleCancellation } from '../src/db/steering.ts'
import { claimWorkerBinding, recordWorkerQuiescence, rebindWorkerDelivery, startWorkerDelivery } from '../src/db/session-bindings.ts'
import { ensureTaskChain, taskChainId } from '../src/db/task-chains.ts'
import { dispatchInTransaction } from '../src/db/worker-dispatches.ts'
import { createSession } from '../src/db/sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { beginModelUsage, finishModelUsage } from '../src/db/model-usage.ts'
import { insertRouterDecision } from '../src/db/router-owner.ts'
import { registerRouterProposal } from '../src/db/router-checks.ts'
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
  reportScope: randomUUID(), profile: 'scoped', mcp: 'tools', digest: 'policy',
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

it('serializes a child chain across DB handles and steers only with a new fence after terminal proof', () => withFile((path) => {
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
  expect(resumed.lease.homeScope).toBe(lease.homeScope)
  expect(resumed.lease.fence).toBeGreaterThan(lease.fence)
  expect(recordWorkerQuiescence(db, lease, proof)).toBe(false)
}))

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
    registerRouterProposal(db, r2, undefined, {
      action: 'stop_worker', callId: 'c', turnId: workerId, generation: 1, digest: 'd',
    }, now + 2003, now + 5000, false)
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
