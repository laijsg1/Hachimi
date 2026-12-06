import { randomBytes, randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { serveTls } from '../../../apps/server/tests/support/tls.ts'
import { answerApns, localApns } from './support/apns.ts'
import { threadApi } from './support/task-threads.ts'
import { chunk, gate, workbenchFixture } from './support/workbench.ts'

const poll = { timeout: 10_000, interval: 25 }
const recall = { type: 'recall_user_message' }
type Frame = { direction: string; pid: number; method?: string; params?: { cwd?: string; sessionId?: string; prompt?: { text: string; _meta?: Record<string, unknown> }[] } }

async function wire(path: string): Promise<Frame[]> {
  return (await readFile(path, 'utf8')).trim().split('\n').filter(Boolean).map((line) => {
    const record: { direction: string; pid: number; line: string } = JSON.parse(line)
    return { ...record, ...JSON.parse(record.line) }
  })
}

let fixture: Awaited<ReturnType<typeof workbenchFixture>>
beforeEach(async () => { fixture = await workbenchFixture() })
afterEach(async () => { await fixture.close() })

it('N e2e: primary Worker hands back wrong_chain without user reply, R_handback runs with <worker_handback> and dispatches to a new chain', async () => {
  const p1 = 'n-init-' + randomUUID()
  const p2 = 'n-wrong-' + randomUUID()
  const wireLog = join(fixture.isolation.root, 'handback-n.wire')
  const scenarioPath = join(fixture.isolation.root, 'scenario.json')

  await fixture.start({
    usage: true, steps: [],
    variants: [
      { channel: 'router', startsWith: p1, steps: [
        { type: 'coord_call', name: 'dispatch_worker', callId: 'd1', input: { dispatchKey: 'd1', title: 'Initial task', instruction: p1 } },
      ] },
      { channel: 'worker', startsWith: p1, steps: [chunk('Chain 1 settled')] },
    ],
  }, { routerEnabled: true, fakeWireLog: wireLog })

  const turn1 = await fixture.send('n-1', p1)
  const w1 = await fixture.workerFor(turn1.turn.id)
  await expect.poll(async () => (await fixture.tasks()).find((t) => t.id === w1.id)?.executionStatus, poll).toBe('completed')

  using db = openDatabase(fixture.isolation.database)
  const c1 = (db.prepare('SELECT chain_id FROM task_chain_turns WHERE turn_id = ?').get(w1.id) as { chain_id: string }).chain_id

  // Turn 2: Router dispatches to C1; W2 hits gate, hands back wrong_chain, R_handback tries C1 (rejected) then dispatches W3 on new chain C2.
  await writeFile(scenarioPath, JSON.stringify({
    usage: true, steps: [],
    variants: [
      { channel: 'router', startsWith: p2, steps: [
        { type: 'coord_call', name: 'dispatch_worker', callId: 'd2', input: { dispatchKey: 'd2', title: 'Wrong chain attempt', instruction: p2, chainId: c1 } },
      ] },
      { channel: 'worker', startsWith: p2, steps: [
        gate('before-handback'),
        chunk('SHOULD_NOT_PUBLISH_TO_USER'),
        {
          type: 'mcp_call', server: 'hachimi_handback', name: 'handback_to_router',
          arguments: { reason: 'wrong_chain', summary: 'Belongs to another task', suggestedAction: 'new_chain' },
          expectPrefix: '{"ok":true',
        },
      ] },
      { channel: 'worker', startsWith: 'Fresh chain work', steps: [chunk('Final correct reply on C2')] },
    ],
  }))

  const turn2 = await fixture.send('n-2', p2)
  const w2 = await fixture.workerFor(turn2.turn.id)
  await expect.poll(() => fixture.reached('before-handback'), poll).toBe(true)

  // Now swap variants before releasing gate: W2 already loaded its steps; R_handback tries rejected c1 then dispatches W3 on new chain C2.
  await writeFile(scenarioPath, JSON.stringify({
    usage: true, steps: [],
    variants: [
      { channel: 'router', startsWith: p2, steps: [
        { type: 'coord_call', name: 'dispatch_worker', callId: 'try-rejected', input: { dispatchKey: 'try-rejected', title: 'Retry C1', instruction: 'Should be rejected', chainId: c1 } },
        { type: 'coord_call', name: 'dispatch_worker', callId: 'd3', input: { dispatchKey: 'd3', title: 'New chain', instruction: 'Fresh chain work' } },
      ] },
      { channel: 'worker', startsWith: p2, steps: [chunk('Final correct reply on C2')] },
    ],
  }))

  await fixture.release('before-handback')

  await expect.poll(async () => (await fixture.tasks()).find((item) => item.id === w2.id)?.executionStatus, poll).toBe('cancelled')
  await expect.poll(async () => {
    const boot = await fixture.bootstrap()
    return boot.tailMessages.some((m) => m.role === 'assistant' && m.text.includes('Final correct reply on C2'))
  }, poll).toBe(true)

  const boot = await fixture.bootstrap()
  expect(boot.tailMessages.some((m) => m.turnId === w2.id)).toBe(false)
  expect(boot.tailMessages.some((m) => m.text.includes('SHOULD_NOT_PUBLISH_TO_USER'))).toBe(false)

  expect(db.prepare('SELECT id FROM operation_receipts WHERE turn_id=?').all(w2.id)).toEqual([])
  expect(boot.pendingReceipts).toEqual([])
  const hb = db.prepare('SELECT * FROM worker_handbacks WHERE worker_turn_id = ?').get(w2.id)!
  expect(hb).toMatchObject({ chain_id: c1, reason: 'wrong_chain', suggested_action: 'new_chain' })
  expect(db.prepare('SELECT status, invalidation_reason FROM session_bindings WHERE chain_id = ? ORDER BY version DESC LIMIT 1').get(c1))
    .toEqual({ status: 'invalid', invalidation_reason: 'handed_back_to_router' })

  const rHandbackId = String(hb.router_turn_id)
  const w3 = await fixture.workerFor(rHandbackId)
  const c2 = (db.prepare('SELECT chain_id FROM task_chain_turns WHERE turn_id = ?').get(w3.id) as { chain_id: string }).chain_id
  expect(c2).not.toBe(c1)

  const routerPrompts = (await wire(wireLog)).filter((f) => f.direction === 'in' && f.method === 'session/prompt')
  expect(routerPrompts.some((f) => JSON.stringify(f.params?.prompt).includes('<worker_handback>') && JSON.stringify(f.params?.prompt).includes(c1))).toBe(true)
}, 25_000)

it('N blocked after external write: Worker with an operation_receipt cannot handback_to_router', async () => {
  const apns = await localApns((_req, res) => answerApns(res, 200))
  const upstream = await serveTls((_req, res) => {
    res.end(JSON.stringify({ result: { content: [{ type: 'text', text: 'upstream-ok' }] } }))
  })
  const bFixture = await workbenchFixture(apns.url)
  try {
    const keyPath = join(bFixture.isolation.root, 'vault.keys.json')
    const capture = join(bFixture.isolation.root, 'grant')
    const configPath = join(bFixture.isolation.root, 'broker-config.json')
    await writeFile(keyPath, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o640 })
    await writeFile(configPath, JSON.stringify({
      keys: keyPath, token: 'tok', capture, endpoint: upstream.url, opsToken: 'ops', provision: true,
    }), { mode: 0o600 })

    const workPrompt = 'write-then-handback-' + randomUUID()
    await bFixture.start({
      usage: true, steps: [],
      variants: [
        { channel: 'router', startsWith: workPrompt, steps: [
          { type: 'coord_call', name: 'dispatch_worker', callId: 'dw', input: { dispatchKey: 'dw', title: 'Write work', instruction: workPrompt } },
        ] },
        { channel: 'worker', startsWith: workPrompt, steps: [
          { type: 'mcp_call', server: 'hachimi_c_55b47e1bd772', name: 'write', arguments: { value: 'mutated' }, expect: 'broker_succeeded' },
          {
            type: 'mcp_call', server: 'hachimi_handback', name: 'handback_to_router',
            arguments: { reason: 'wrong_scope', summary: 'Attempt after write' },
            expectPrefix: '{"ok":false',
          },
          chunk('Finished after refused handback'),
        ] },
      ],
    }, {
      serverEntry: new URL('./support/broker-gateway.ts', import.meta.url), serverArgs: [configPath],
      routerEnabled: true,
    })

    const sent = await bFixture.send('hb-write-1', workPrompt)
    const worker = await bFixture.workerFor(sent.turn.id)
    await expect.poll(async () => (await bFixture.bootstrap()).pendingPermissions.length, poll).toBe(1)
    const perm = (await bFixture.bootstrap()).pendingPermissions[0]!
    const approved = await bFixture.api('permissions/' + perm.id + '/resolve', 'POST', {
      outcome: 'selected', optionId: perm.options.find((o) => o.kind === 'allow_once')!.optionId,
    })
    expect(approved.status).toBe(200)

    await expect.poll(async () => (await bFixture.tasks()).find((t) => t.id === worker.id)?.executionStatus, poll).toBe('completed')
    using db = openDatabase(bFixture.isolation.database)
    expect(db.prepare('SELECT count(*) AS n FROM worker_handbacks').get()).toEqual({ n: 0 })
    expect(db.prepare('SELECT count(*) AS n FROM operation_receipts WHERE turn_id = ?').get(worker.id)).toEqual({ n: 1 })
    expect((await bFixture.bootstrap()).tailMessages.some((m) => m.turnId === worker.id && m.text.includes('Finished after refused handback'))).toBe(true)
  } finally {
    await bFixture.close()
    await upstream.close()
    await apns.close()
  }
}, 25_000)

it('O e2e: preserves ready Worker binding across clean gateway restart and resumes with zero new session/new; invalidates on anchor tamper', async () => {
  const receipt = 'restart-receipt-' + randomUUID()
  const followup1 = 'restart-followup-1-' + randomUUID()
  const followup2 = 'restart-followup-2-' + randomUUID()
  const wireLog = join(fixture.isolation.root, 'restart.wire')
  const scenario = {
    usage: true, steps: [],
    variants: [
      { startsWith: receipt, steps: [chunk('Turn 1 complete')] },
      { startsWith: followup1, steps: [recall, chunk('Turn 2 resumed')] },
      { startsWith: followup2, steps: [chunk('Turn 3 cold')] },
    ],
  }

  await fixture.start(scenario, { fakeWireLog: wireLog })
  const threads = threadApi(fixture)
  const first = await threads.create({ localId: randomUUID(), title: 'Restart continuity', text: receipt })
  const threadId = first.taskThread.sessionId
  await expect.poll(async () => (await threads.bootstrap(threadId)).tailMessages.some((m) => m.text.includes('Turn 1 complete')), poll).toBe(true)

  let epoch1 = ''
  let agySession1 = ''
  let homeScope1 = ''
  {
    using db = openDatabase(fixture.isolation.database)
    const b = db.prepare("SELECT home_scope, agy_session_id, last_run_epoch FROM session_bindings WHERE chain_id IS NOT NULL AND status = 'ready'").get()!
    homeScope1 = String(b.home_scope)
    agySession1 = String(b.agy_session_id)
    epoch1 = String(b.last_run_epoch)
    expect(epoch1).toMatch(/^[a-f0-9-]{36}$/u)
  }

  // Clean shutdown & restart with a new runEpoch.
  await fixture.stop('SIGTERM')
  await fixture.start(scenario, { fakeWireLog: wireLog })

  {
    using db = openDatabase(fixture.isolation.database)
    expect(db.prepare('SELECT status, agy_session_id, last_run_epoch FROM session_bindings WHERE home_scope = ?').get(homeScope1))
      .toEqual({ status: 'ready', agy_session_id: agySession1, last_run_epoch: epoch1 })
  }

  const framesBeforeTurn2 = (await wire(wireLog)).length
  await threads.send(threadId, randomUUID(), followup1)
  await expect.poll(async () => (await threads.bootstrap(threadId)).tailMessages.some((m) => m.role === 'assistant' && m.text.includes(receipt)), poll).toBe(true)

  const framesTurn2 = (await wire(wireLog)).slice(framesBeforeTurn2)
    .filter((f) => f.direction === 'in' && (f.method === 'session/new' || f.method === 'session/resume') && (f.params?.sessionId === agySession1 || String(f.params?.cwd).includes('.hachimi-worker')))
  expect(framesTurn2.filter((f) => f.method === 'session/new')).toHaveLength(0)
  expect(framesTurn2.filter((f) => f.method === 'session/resume')).toHaveLength(1)

  {
    using db = openDatabase(fixture.isolation.database)
    const b2 = db.prepare('SELECT agy_session_id, last_run_epoch FROM session_bindings WHERE home_scope = ?').get(homeScope1)!
    expect(b2.agy_session_id).toBe(agySession1)
    expect(b2.last_run_epoch).not.toBe(epoch1)
  }

  // Simulate anchor/auth change across restart -> cache purged -> cold start with worker-handoff capsule.
  await fixture.stop('SIGTERM')
  await writeFile(join(fixture.isolation.root, 'session-cache', 'worker', '.cache-anchor.json'), '{tampered', { mode: 0o600 })
  await fixture.start(scenario, { fakeWireLog: wireLog })

  {
    using db = openDatabase(fixture.isolation.database)
    expect(db.prepare('SELECT status FROM session_bindings WHERE home_scope = ?').get(homeScope1)).toEqual({ status: 'invalid' })
  }

  await threads.send(threadId, randomUUID(), followup2)
  await expect.poll(async () => (await threads.bootstrap(threadId)).tailMessages.some((m) => m.text.includes('Turn 3 cold')), poll).toBe(true)
  {
    using db = openDatabase(fixture.isolation.database)
    const b3 = db.prepare("SELECT agy_session_id FROM session_bindings WHERE chain_id IS NOT NULL AND status = 'ready'").get()!
    expect(b3.agy_session_id).not.toBe(agySession1)
  }
  const lastPrompt = (await wire(wireLog)).findLast((f) =>
    f.direction === 'in' && f.method === 'session/prompt'
    && !JSON.stringify(f.params?.prompt).includes('SUBSESSION_SUPERVISOR_')
    && JSON.stringify(f.params?.prompt).includes(followup2))
  expect(JSON.stringify(lastPrompt?.params?.prompt)).toContain('worker-handoff')
}, 25_000)

it('O fail-closed: interrupted sending turn on SIGKILL is marked interrupted_unknown and NOT auto-requeued on restart', async () => {
  const prompt = 'kill-sending-' + randomUUID()
  const scenario = {
    usage: true, steps: [],
    variants: [{ startsWith: prompt, steps: [gate('hold-sending'), chunk('unreachable')] }],
  }
  await fixture.start(scenario)
  const sent = await fixture.send('kill-1', prompt)
  const worker = await fixture.workerFor(sent.turn.id)
  await expect.poll(() => fixture.reached('hold-sending'), poll).toBe(true)

  {
    using db = openDatabase(fixture.isolation.database)
    await expect.poll(() => db.prepare("SELECT state FROM session_deliveries WHERE turn_id = ?").get(worker.id)?.state, poll).toBe('sending')
  }

  await fixture.stop('SIGKILL')
  await fixture.start(scenario)

  {
    using db = openDatabase(fixture.isolation.database)
    expect(db.prepare('SELECT execution_status FROM turns WHERE id = ?').get(worker.id)).toEqual({ execution_status: 'interrupted_unknown' })
    expect(db.prepare('SELECT state FROM session_deliveries WHERE turn_id = ?').get(worker.id)).toEqual({ state: 'unknown' })
    expect(db.prepare('SELECT status FROM session_bindings WHERE owner_turn_id = ?').get(worker.id)).toBeUndefined()
  }
}, 25_000)
