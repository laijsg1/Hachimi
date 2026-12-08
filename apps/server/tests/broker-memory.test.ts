import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectTurnV1 } from '@hachimi/protocol'
import { expect, it } from 'vitest'
import { openDatabase, transaction } from '../src/db/database.ts'
import { memoryRevision, readMemory } from '../src/db/memory-items.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { claimTask, completeTask } from '../src/db/primary-tasks.ts'
import { claimWorkerBinding, recordWorkerMemoryTarget, recordWorkerQuiescence, startWorkerDelivery } from '../src/db/session-bindings.ts'
import { createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { mcpAuthorizationTightened } from '../src/services/broker-tools.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { gatewaySessionCache } from '../src/services/gateway-session-cache.ts'
import { createMcpBroker } from '../src/services/mcp-broker.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createTurnProgress } from '../src/services/turn-progress.ts'
import { mountWorkerTools } from '../src/services/worker-tools.ts'

it.each(['self', 'interleaved external'] as const)('audits human thread writes and fences delivery on %s forget', async mode => {
  const dir = await mkdtemp(join(tmpdir(), 'memory-grant-'))
  using db = openDatabase(':memory:')
  const now = Date.now()
  const primary = initializePrimary(db, now)
  const runEpoch = randomUUID()
  const events = createGatewayEvents()
  const controller = new AbortController()
  const permissions = createPermissionCoordinator(db, runEpoch, events, async () => {}, controller.signal, 60_000, () => {})
  const cache = await gatewaySessionCache(db, dir, { path: ':memory:', token: '', launch: { cwd: dir, args: [], executable: process.execPath } })
  const broker = await createMcpBroker({ db, runEpoch, events, vault: createVaultStore(dir, join(dir, 'keys')),
    permissions, onMemoryChanged: cache.contextChanged })
  const setup = { sessionId: randomUUID(), providerVersion: '1', thought: 'medium', model: 'hydrogen' }
  function startThread() {
    transaction(db, () => createTaskThreadInTransaction(db, primary, { localId: randomUUID(), text: randomUUID() },
      { now, runEpoch, maxPromptBytes: 100000 }, { key: randomUUID() }))
    const task = claimTask(db, primary, 'worker', runEpoch, now)!
    const env = { account: 'owner', credential: 'cred', cwd: dir, reportScope: randomUUID(), backend: 'local',
      project: null, profile: 'scoped', mcp: '{}', digest: 'local' }
    const { lease } = claimWorkerBinding(db, task, 1, env, { inputDigest: task.id, accept: () => undefined })!
    recordWorkerMemoryTarget(db, lease, task.memoryRevision, 0, 0, true)
    startWorkerDelivery(db, lease, setup)
    recordWorkerQuiescence(db, lease, { processId: randomUUID(), processGeneration: 1, contextTokens: 100, modelCallMs: now })
    return { task, scope: lease.homeScope }
  }
  try {
    const unrelated = startThread()
    completeTask(db, unrelated.task, 'completed', now, null, { text: 'first', attachments: [] })
    const opts = () => ({ author: { kind: 'reviewer' as const }, now, snapshotRevision: memoryRevision(db), redact: (s: string) => s })
    commitMemoryEdits(db, [{ op: 'add', bucket: 'memory', content: randomUUID() }], opts())
    const { task, scope } = startThread()
    let aborted = false
    cache.watchResume(scope, () => { aborted = true })
    const progress = createTurnProgress(projectTurnV1(task), events)
    const mount = () => mountWorkerTools(broker, task, progress, controller.signal, {
      connectors: [], workbench: [], recall: false, message: '', onExternalCall() {},
    })
    const tools = mount()
    const server = tools.servers.find(s => s.name === 'hachimi_memory')!
    if (!('url' in server)) throw Error('expected HTTP mount')
    const rpc = async (method: string, id?: number, params?: unknown) => {
      const response = await fetch(server.url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: server.headers[0]!.value },
        body: JSON.stringify({ jsonrpc: '2.0', method, id, params }) })
      return response.status === 202 ? undefined : (await response.json()).result
    }
    await rpc('initialize', 1, { protocolVersion: '2025-06-18' })
    await rpc('notifications/initialized')
    expect((await rpc('tools/list', 2)).tools.map((t: { name: string }) => t.name)).toEqual(['memory'])
    const call = async (id: number, args: object) => JSON.parse((await rpc('tools/call', id, { name: 'memory', arguments: { target: 'user', ...args } })).content[0].text)
    const add = { action: 'add', content: randomUUID() }
    db.prepare(`INSERT INTO task_thread_auto_replies(message_id,session_id,source_turn_id,target_turn_id,reason,created_at_ms)
      VALUES (?,?,?,?,?,?)`).run(task.userMessageId, task.sessionId, unrelated.task.id, task.id, 'decision', now)
    const automated = mount()
    expect(automated.signature).toBe(tools.signature)
    expect(mcpAuthorizationTightened(tools.signature, automated.signature)).toBe(false)
    expect(mcpAuthorizationTightened(tools.signature, '{"v":2,"connectors":{},"serverNames":{}}')).toBe(true)
    expect(await call(3, add)).toEqual({ ok: false, error: 'memory_write_not_allowed_in_automated_turn' })
    db.prepare('DELETE FROM task_thread_auto_replies WHERE message_id=?').run(task.userMessageId)
    db.prepare("UPDATE messages SET role='system' WHERE id=?").run(task.userMessageId)
    expect(await call(4, add)).toEqual({ ok: false, error: 'memory_write_not_allowed_in_automated_turn' })
    db.prepare("UPDATE messages SET role='user' WHERE id=?").run(task.userMessageId)
    expect(await call(5, add)).toMatchObject({ ok: true, handle: 'u1' })
    expect(await call(5, add)).toMatchObject({ ok: true, duplicate: true })
    const oldText = add.content.slice(3)
    expect(await call(51, { action: 'replace', oldText: 'unmatched', content: randomUUID() })).toMatchObject({ ok: false, error: 'memory_target_missing' })
    expect(await call(52, { action: 'add', content: oldText })).toMatchObject({ ok: true })
    expect(await call(53, { action: 'replace', oldText, content: randomUUID() })).toMatchObject({ ok: false, error: 'memory_target_ambiguous' })
    expect(await call(6, { action: 'add', content: 'Bearer abcdefgh' })).toMatchObject({ ok: true, handle: 'u3' })
    expect(readMemory(db).items.find(f => f.handle === 'u3')?.content).toBe('[已隐藏]')
    expect(await call(7, { action: 'replace', targets: ['u1', 'u3'], content: randomUUID() })).toMatchObject({ ok: true, handle: 'u4' })
    expect(await call(8, { action: 'remove', targetId: 'u4' })).toMatchObject({ ok: true })
    // Escaping '&' costs five bytes. The second insert exceeds the user bucket.
    expect(await call(80, { action: 'add', content: '&'.repeat(480) })).toMatchObject({ ok: true })
    expect(await call(81, { action: 'add', content: '&'.repeat(479) })).toMatchObject({
      ok: false, error: 'memory_budget_exceeded', budget: { limitBytes: 3584 }, hint: expect.any(String),
    })
    expect(await call(9, { action: 'remove', targetId: 'u1', privacy: true })).toMatchObject({ ok: true })
    const audit = db.prepare("SELECT e.*,d.turn_id FROM memory_events e JOIN session_deliveries d ON d.rowid=e.author_delivery_id WHERE e.op='forget'").get()
    expect(audit).toMatchObject({ author_scope: scope, author_turn_id: task.id, turn_id: task.id, author_kind: 'thread', tool_call_id: 'memory:9' })
    expect(aborted).toBe(false)
    const binding = (home: string) => db.prepare('SELECT status,invalidation_reason FROM session_bindings WHERE home_scope=?').get(home)
    expect(binding(unrelated.scope)?.status).toBe('ready')
    if (mode === 'interleaved external') {
      forgetMemoryItem(db, 'm1', now)
      commitMemoryEdits(db, [{ op: 'add', bucket: 'memory', content: randomUUID() }], opts())
      commitMemoryEdits(db, [{ op: 'forget', bucket: 'memory', targets: ['m2'] }],
        { ...opts(), author: { kind: 'thread', scope, turnId: task.id, toolCallId: 'another-self' } })
      cache.contextChanged()
      expect(aborted).toBe(true)
    }
    const settled = completeTask(db, task, 'completed', now, null, { text: 'done', attachments: [] })
    expect(settled?.task.executionStatus).toBe(mode === 'self' ? 'completed' : 'interrupted_unknown')
    expect(settled?.message?.role === 'assistant').toBe(mode === 'self')
    expect(binding(scope)).toEqual({ status: 'invalid', invalidation_reason: mode === 'self' ? 'worker_self_forget' : 'memory_forgotten' })
    expect(binding(unrelated.scope)?.status).toBe('ready')
    await automated.revoke()
    await tools.revoke()
    progress.stop()
  } finally {
    controller.abort()
    permissions.close()
    await broker.close()
    await cache.prune()
    await rm(dir, { recursive: true, force: true })
  }
})
