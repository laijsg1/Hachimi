import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { Agent, request } from 'node:http'
// eslint-disable-next-line hachimi/no-fixed-wait -- observe that lease.drain() stays pending while a partial HTTP request is mid-body before finishing EOF
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { expect, it } from 'vitest'
import type { RouterActivation } from '../src/acp/router-cache-scope.ts'
import { createSessionCache, prepareSessionCacheRoot } from '../src/acp/session-cache-home.ts'
import { prepareRouterCwd } from '../src/acp/router-profile.ts'
import { scopedRouterInput, zeroToolPrompt } from '../src/acp/scoped-router.ts'
import { routerRoundWire } from '../src/acp/router-round-wire.ts'
import { createAttachmentStore } from '../src/services/attachments.ts'
import { createRouterContinuation } from '../src/services/router-continuation.ts'
import { createRouterCoordServer, routerToolDeclarations } from '../src/services/router-coord-server.ts'
import { projectRouterInput, routerDigest } from '../src/services/router-projection.ts'
import { routerSessionPrompt } from '../src/services/router-prompt.ts'
import { createRouterTools } from '../src/services/router-tools.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readTaskContext } from '../src/db/primary-read.ts'
import { claimScheduledTask, claimTask } from '../src/db/primary-tasks.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { insertTimelineMessage } from '../src/db/sessions.ts'
import { confirmRouterDelivery, prepareRouterDelivery, readRouterBinding, readRouterSession, settleRouterDelivery, startRouterDelivery } from '../src/db/router-sessions.ts'
import { finishRouterDecision, insertRouterDecision } from '../src/db/router-decisions.ts'
import { recoverPrimaryTasks } from '../src/db/steering.ts'
import { createRouterReadback, messagePointer } from '../src/services/router-readback.ts'

const append = 'Approved coordination prompt.'
const meta = (value: string) => ({ antigravity: { systemPrompt: { append: value } } })
const frame = (method: string, params: object) => ({ jsonrpc: '2.0', id: 1, method, params })

function activation(cwd: string) {
  return {
    format: 1, role: 'router', mode: 'coord', cwd, sessionId: randomUUID(), homeScope: randomUUID(),
    routerId: randomUUID(), epoch: randomUUID(), fence: 3, account: randomUUID(), credential: 'remote-managed',
    mount: { type: 'http', name: 'hachimi_coord', url: 'http://127.0.0.1:18077/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer ' + randomBytes(32).toString('hex') }] },
  } satisfies RouterActivation
}

it('permits only the approved resume ID, canonical empty cwd, exact append and current grant', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'router-cache-wire-')))
  try {
    const cwd = await prepareRouterCwd(root)
    const scope = activation(cwd)
    const restore = { sessionId: scope.sessionId, cwd, mcpServers: [scope.mount], _meta: meta(append) }
    const send = (params: object, mode: 'coord' | 'both' | 'zero_tool' = 'coord', approved: RouterActivation = scope, method = 'session/resume') =>
      pipeline(Readable.from([Buffer.from(JSON.stringify(frame(method, params)) + '\n')]),
        scopedRouterInput(cwd, 18077, undefined, append, mode, approved).resume())
    await expect(send(restore)).resolves.toBeUndefined()
    for (const input of [
      { ...restore, sessionId: randomUUID() }, { ...restore, _meta: undefined }, { ...restore, cwd: root },
      { ...restore, mcpServers: [activation(cwd).mount] }, { ...restore, _meta: meta('') },
      { ...restore, mcpServers: [], _meta: meta(zeroToolPrompt) },
      { ...restore, mcpServers: [{ ...scope.mount, headers: [...scope.mount.headers, ...scope.mount.headers] }] },
    ]) await expect(send(input)).rejects.toThrow('router_session_forbidden')
    await expect(send(restore, 'coord', { ...scope, mount: undefined })).rejects.toThrow('router_session_forbidden')
    await expect(send(restore, 'both')).rejects.toThrow('router_session_forbidden')
    await expect(send(restore, 'zero_tool')).rejects.toThrow('router_session_forbidden')
    await expect(send(restore, 'coord', scope, 'session/load')).rejects.toThrow('router_method_forbidden')
    await expect(send(restore, 'coord', scope, 'session/new')).rejects.toThrow('router_session_forbidden')
  } finally { await rm(root, { recursive: true, force: true }) }
})

function task(db: ReturnType<typeof openDatabase>, sessionId: string, epoch: string, text: string, now: number) {
  const origin = admitPrimaryMessage(db, sessionId, { localId: randomUUID(), text }, {
    runEpoch: epoch, now, deterministic: false, desktop: false, maxPromptBytes: 12 * 1024 * 1024,
  })
  if (origin.result !== 'created') throw new Error('Expected a new input')
  const turn = claimTask(db, sessionId, 'router', epoch, now + 1001)!
  insertRouterDecision(db, turn, true, now + 1001)
  return { ...origin, turn }
}

it('keeps HTTP and business tool quotas per grant and rejects an old bearer on the same socket and a fresh socket', async () => {
  using db = openDatabase(':memory:')
  const session = initializePrimary(db, 1)
  const turn = task(db, session, randomUUID(), 'coord request ' + randomUUID(), 100).turn
  const coord = await createRouterCoordServer()
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  const signal = new AbortController().signal
  let oldCallbacks = 0
  let newCallbacks = 0
  const first = createRouterTools(db, turn, { signal, maxSettledOrder: 0, opening: () => '', onMutation: () => undefined })
  const second = createRouterTools(db, turn, { signal, maxSettledOrder: 0, opening: () => '', onMutation: () => undefined })
  const grants = [coord.issue(turn, signal, first.live, (call) => { oldCallbacks++; return first.tool(call) }, () => undefined)]
  let id = 0
  const send = (authorization: string, method: string, params?: object, reuse = true) => new Promise<{
    status: number | undefined; port: number | undefined; body: string
  }>((resolve, reject) => {
    const call = request(grants[0]!.server.url, { method: 'POST', agent: reuse ? agent : false,
      headers: { authorization, 'content-type': 'application/json' } }, (res) => {
      const port = res.socket.localPort
      let body = ''
      res.setEncoding('utf8').on('data', (data: string) => { body += data })
      res.on('end', () => resolve({ status: res.statusCode, port, body }))
    })
    call.on('error', reject)
    call.end(JSON.stringify({ jsonrpc: '2.0', ...(method !== 'notifications/initialized' && { id: ++id }), method, params }))
  })
  const handshake = async (token: string) => {
    expect((await send(token, 'initialize', { protocolVersion: '2025-11-25' })).status).toBe(200)
    expect((await send(token, 'notifications/initialized')).status).toBe(202)
    expect((await send(token, 'tools/list')).status).toBe(200)
  }
  try {
    const old = grants[0]!.server.headers[0]!.value
    await handshake(old)
    const args = { name: 'list_workers', arguments: {} }
    const onSocket = await send(old, 'tools/call', args)
    expect(onSocket.status).toBe(200)
    for (let n = 1; n < 32; n++) expect((await send(old, 'tools/call', args)).body).not.toContain('已达到本轮')
    expect((await send(old, 'tools/call', args)).body).toContain('已达到本轮')
    await grants[0]!.drain()
    grants.push(coord.issue(turn, signal, second.live, (call) => { newCallbacks++; return second.tool(call) }, () => undefined))
    const fresh = grants[1]!.server.headers[0]!.value
    expect(fresh).not.toBe(old)
    expect(fresh).toMatch(/^Bearer [a-f0-9]{64}$/u)
    const denied = await send(old, 'tools/call', args)
    expect(denied).toMatchObject({ status: 401, port: onSocket.port })
    expect((await send(old, 'tools/call', args, false)).status).toBe(401)
    expect((await send(fresh, 'tools/call', args)).status).toBe(400)
    await handshake(fresh)
    expect((await send(fresh, 'tools/call', args)).body).not.toContain('已达到本轮')
    expect([oldCallbacks, newCallbacks]).toEqual([33, 1])
    for (let n = 0; n < 43; n++) expect((await send(fresh, 'ping')).status).toBe(200)
    expect((await send(fresh, 'ping')).status).toBe(429)
  } finally {
    for (const grant of grants) grant.revoke()
    agent.destroy()
    await coord.close()
  }
})

it('ignores restored text, usage and tool frames before the prompt and drops them after the terminal response', async () => {
  const scope = activation('/tmp/router-empty')
  const round = { mode: 'coord' as const, session: scope.sessionId, tools: new Set<string>() }
  const wire = routerRoundWire({ cwd: scope.cwd, port: 18077, systemPromptAppend: append, sessions: new Set(),
    activation: scope, round: () => round, deny: () => { throw new Error('replayed permission must be cancelled without failing setup') } })
  const update = (sessionUpdate: string, extra: object = {}) => ({
    jsonrpc: '2.0', method: 'session/update', params: { sessionId: scope.sessionId, update: { sessionUpdate, ...extra } },
  })
  const frames = [
    update('agent_message_chunk', { content: { type: 'text', text: 'stale body' } }),
    update('usage_update', { used: 1_000_000, size: 1_000_000 }),
    update('tool_call', { toolCallId: randomUUID(), name: 'mcp_hachimi_coord_dispatch_worker' }),
  ]
  const permission = frame('session/request_permission', { sessionId: scope.sessionId, options: [],
    toolCall: { name: 'mcp_hachimi_coord_dispatch_worker' } })
  const output: string[] = []
  wire.output.on('data', (chunk: Buffer) => output.push(chunk.toString()))
  const asLine = (value: object) => Buffer.from(JSON.stringify(value) + '\n')
  for (const value of [...frames, permission]) wire.output.write(asLine(value))
  expect(wire.prompting()).toBe(false)
  expect(output).toEqual([asLine(permission).toString()])
  wire.input.resume()
  wire.input.write(asLine(frame('session/prompt', { sessionId: scope.sessionId, prompt: [] })))
  expect(wire.prompting()).toBe(true)
  wire.output.write(asLine(update('agent_message_chunk', { content: { type: 'text', text: 'current' } })))
  wire.output.write(asLine({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } }))
  for (const value of frames) wire.output.write(asLine(value))
  expect(wire.prompting()).toBe(false)
  expect(output).toHaveLength(3)
  expect(round.tools.size).toBe(0)
  wire.input.destroy()
  wire.output.destroy()
})

it('rolls back decision and watermark on a CAS conflict, and never requeues sending after recovery', () => {
  using db = openDatabase(':memory:')
  const sessionId = initializePrimary(db, 1)
  const request = task(db, sessionId, randomUUID(), 'uncertain input', 100)
  const turn = request.turn
  const env = { account: randomUUID(), credential: 'anonymous', backend: 'local', cwd: '/tmp/router-empty', digest: 'policy', mcp: 'coord' }
  const target = { seq: request.message.seq, settled: 0, memory: turn.memoryRevision, ambient: 0, previousSeq: 0, previousSettled: 0,
    previousMemory: 0, previousAmbient: 0, inputDigest: 'input', tasksDigest: 'tasks',
    projection: { privacy: 0, vault: false, radar: {}, tasks: {}, memory: {}, ambient: {} } }
  const lease = prepareRouterDelivery(db, turn, env, [{ messageId: request.message.id, seq: request.message.seq }], target, undefined)!
  expect(db.prepare('SELECT prompt_started FROM router_batches').get()?.prompt_started).toBe(0)
  expect(db.prepare('SELECT state FROM session_deliveries').get()?.state).toBe('prepared')
  const setup = { sessionId: randomUUID(), providerVersion: 'fake', model: 'neon', thought: 'medium' }
  expect(startRouterDelivery(db, lease, setup)).toBe(true)
  expect(db.prepare('SELECT prompt_started FROM router_batches').get()?.prompt_started).toBe(1)
  expect(confirmRouterDelivery(db, lease, { processId: randomUUID(), processGeneration: 1, modelCallMs: 1, contextTokens: 12 })).toBe(true)
  db.prepare('UPDATE router_sessions SET memory_revision=1 WHERE primary_session_id=?').run(sessionId)
  expect(() => finishRouterDecision(db, turn, 1500, { status: 'completed', text: 'one reply', fallback: false, timedOut: false }))
    .toThrow('router_watermark_conflict')
  expect(readRouterSession(db, sessionId).seq).toBe(0)
  expect(db.prepare('SELECT phase FROM router_decisions').get()?.phase).toBe('pending')
  expect(db.prepare('SELECT state FROM session_deliveries').get()?.state).toBe('sending')
  transaction(db, () => { db.exec('DELETE FROM router_batch_members; DELETE FROM router_batches') })
  recoverPrimaryTasks(db, 2000, randomUUID())
  expect(db.prepare('SELECT state FROM session_deliveries').get()?.state).toBe('unknown')
  expect(db.prepare('SELECT status FROM session_bindings').get()?.status).toBe('invalid')
  expect(db.prepare('SELECT execution_status FROM turns WHERE id=?').get(turn.id)?.execution_status).toBe('failed')
})

it('uses scoped pointers to read the rest of a long authenticated message and blocks revoked, foreign and future sources', async () => {
  using db = openDatabase(':memory:')
  const sessionId = initializePrimary(db, 1)
  const text = '往返读取<&>"'.repeat(111) + randomUUID()
  const { message } = task(db, sessionId, randomUUID(), text, 100)
  let valid = true
  const readback = createRouterReadback(db, { sessionId, watermarkSeq: message.seq, maxSettledOrder: 0, memoryRevision: 1 }, () => valid)
  const pointer = messagePointer(sessionId, message.id, message.seq, text)
  const first = await readback.read({ pointer })
  expect(first).toMatchObject({ dataOnly: true, cursor: 0, nextCursor: expect.any(Number) })
  if (!('nextCursor' in first) || first.nextCursor === null) throw new Error('Expected a first page')
  expect(await readback.read({ pointer, cursor: first.nextCursor })).toMatchObject({ dataOnly: true, nextCursor: null })
  expect(await readback.read({ pointer: { ...pointer, sessionId: randomUUID() } })).toHaveProperty('error')
  expect(await readback.read({ pointer: { ...pointer, seq: message.seq + 1 } })).toHaveProperty('error')
  valid = false
  expect(await readback.read({ pointer })).toHaveProperty('error')
})

it('enforces two-layer coord auth: connection-level methods work unleased, unleased tools/call returns HTTP 200 isError, and turns get fresh 48-call quotas', async () => {
  using db = openDatabase(':memory:')
  const session = initializePrimary(db, 1)
  const t1 = task(db, session, randomUUID(), 'turn 1 ' + randomUUID(), 100).turn
  const t2 = task(db, session, randomUUID(), 'turn 2 ' + randomUUID(), 2000).turn
  const coord = await createRouterCoordServer()
  let disconnected = 0
  const conn = coord.openConnection(session, () => { disconnected++ })
  const token = conn.server.headers[0]!.value
  let id = 0
  const post = (method: string, params?: unknown, notify = false) => fetch(conn.server.url, {
    method: 'POST',
    headers: { authorization: token, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', ...(!notify && { id: ++id }), method, params }),
  })
  try {
    expect((await post('initialize', { protocolVersion: '2025-11-25' })).status).toBe(200)
    expect((await post('notifications/initialized', undefined, true)).status).toBe(202)
    expect((await post('tools/list')).status).toBe(200)
    expect((await post('notifications/roots/list_changed', {}, true)).status).toBe(202)
    expect((await post('ping')).status).toBe(200)

    const unleased = await post('tools/call', { name: 'list_workers', arguments: {} })
    expect(unleased.status).toBe(200)
    const unleasedJson = await unleased.json() as { result: { isError?: boolean; content: { text: string }[] } }
    expect(unleasedJson.result.isError).toBe(true)
    expect(JSON.parse(unleasedJson.result.content[0]!.text)).toEqual({ error: 'router_turn_inactive' })
    expect(conn.lateCalls).toBe(1)
    expect(conn.live).toBe(true)

    const lease1 = conn.attachTurn(t1, new AbortController().signal, () => true, () => [])
    // Prior notifications/pings do not count against turn 1's 48-call HTTP quota.
    for (let i = 0; i < 48; i++) {
      const res = await post('tools/call', { name: 'list_workers', arguments: {} })
      expect(res.status).toBe(200)
      expect((await res.json() as { result: { isError?: boolean } }).result.isError).not.toBe(true)
    }
    for (const n of [49, 50]) {
      const res = await post('tools/call', { name: 'list_workers', arguments: {} })
      expect(res.status, String(n)).toBe(200)
      expect((await res.json()).result).toEqual({ isError: true, content: [{ type: 'text', text: JSON.stringify({
        error: 'router_request_limit', message: '本轮协调调用次数已达上限',
      }) }] })
      expect(conn.lateCalls).toBe(1)
    }
    expect(await lease1.drain()).toBe(true)
    expect(conn.live).toBe(true)

    // Between turns, notifications still work and tools/call returns isError: true without revoking connection.
    expect((await post('notifications/roots/list_changed', {}, true)).status).toBe(202)
    const between = await post('tools/call', { name: 'list_workers', arguments: {} })
    expect(between.status).toBe(200)
    expect((await between.json() as { result: { isError?: boolean } }).result.isError).toBe(true)
    expect(conn.lateCalls).toBe(2)

    const tools2 = createRouterTools(db, t2, { signal: new AbortController().signal, maxSettledOrder: 0, opening: () => '', onMutation: () => undefined })
    const lease2 = conn.attachTurn(t2, new AbortController().signal, tools2.live, tools2.tool)
    const turn2Res = await post('tools/call', { name: 'list_workers', arguments: {} })
    expect(turn2Res.status).toBe(200)
    expect((await turn2Res.json() as { result: { isError?: boolean } }).result.isError).not.toBe(true)
    expect(await lease2.drain()).toBe(true)

    // Drain timeout (>750ms) returns false without revoking the connection.
    const gate = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const lease3 = conn.attachTurn(t2, new AbortController().signal, () => true, async () => { entered.resolve(); await gate.promise; return [] })
    const pendingCall = post('tools/call', { name: 'list_workers', arguments: {} })
    await entered.promise
    expect(await lease3.drain()).toBe(false)
    expect(conn.live).toBe(true)
    gate.resolve()
    await pendingCall
    expect(disconnected).toBe(0)

    // P0-1: HTTP admission binds turn lease before body parsing; drain() waits for body parsing,
    // and requests admitted between turns cannot hijack a newly attached Turn B lease.
    const partialCall = (bodyTail: string, onHeadersFlushed: () => Promise<void> | void) => {
      const responseReady = Promise.withResolvers<{ status: number | undefined; body: string }>()
      const req = request(conn.server.url, {
        method: 'POST',
        headers: { authorization: token, 'content-type': 'application/json' },
      }, (res) => {
        let body = ''
        res.setEncoding('utf8').on('data', (chunk: string) => { body += chunk })
        res.on('end', () => responseReady.resolve({ status: res.statusCode, body }))
      })
      req.write('{"jsonrpc":"2.0","id":99,')
      return {
        finish: async () => {
          await onHeadersFlushed()
          req.end(bodyTail)
          return responseReady.promise
        },
      }
    }

    // 1) Admitted during Turn A: Turn A's drain() waits for the request while it is still parsing its body.
    let toolACalled = 0
    const leaseA = conn.attachTurn(t1, new AbortController().signal, () => true, () => { toolACalled++; return [] })
    let drainSettled = false
    let drainPromise!: Promise<boolean>
    const slowA = partialCall('"method":"tools/call","params":{"name":"list_workers","arguments":{}}}', async () => {
      await delay(25)
      drainPromise = leaseA.drain().then((clean) => { drainSettled = true; return clean })
      await delay(25)
      expect(drainSettled).toBe(false)
    })
    const resA = await slowA.finish()
    expect(await drainPromise).toBe(true)
    expect(resA.status).toBe(200)
    expect(JSON.parse((JSON.parse(resA.body) as { result: { content: { text: string }[] } }).result.content[0]!.text))
      .toEqual({ error: 'router_turn_inactive' })
    expect(toolACalled).toBe(0)

    // 2) Admitted between turns, body finishes after Turn B attaches: must NOT run Turn B's tool.
    let toolBCalled = 0
    let leaseB!: ReturnType<typeof conn.attachTurn>
    const slowBetween = partialCall('"method":"tools/call","params":{"name":"list_workers","arguments":{}}}', async () => {
      await delay(25)
      leaseB = conn.attachTurn(t2, new AbortController().signal, () => true, () => { toolBCalled++; return [] })
    })
    const resB = await slowBetween.finish()
    expect(resB.status).toBe(200)
    const jsonB = JSON.parse(resB.body) as { result: { isError?: boolean; content: { text: string }[] } }
    expect(jsonB.result.isError).toBe(true)
    expect(JSON.parse(jsonB.result.content[0]!.text)).toEqual({ error: 'router_turn_inactive' })
    expect(toolBCalled).toBe(0)
    expect(await leaseB.drain()).toBe(true)
  } finally {
    conn.revoke()
    expect(disconnected).toBe(1)
    await coord.close()
  }
})

it('R11+R12: includes unconsumed user messages in non-seed delta and appends batch instructions on non-seed batches', async () => {
  using db = openDatabase(':memory:')
  const sessionId = initializePrimary(db, 1)
  const epoch = randomUUID()
  const seed = admitPrimaryMessage(db, sessionId, { localId: 'm1', text: 'First router message' }, {
    runEpoch: epoch, now: 100, deterministic: false, desktop: false, maxPromptBytes: 12 * 1024 * 1024,
  })
  if (seed.result !== 'created') throw new Error('expected m1')
  const t1 = claimTask(db, sessionId, 'router', epoch, 2000)!
  insertRouterDecision(db, t1, true, 2000)
  const env = { account: randomUUID(), credential: 'anonymous', backend: 'local', cwd: '/tmp/router-empty', digest: 'policy', mcp: 'coord' }
  const target1 = {
    seq: seed.message.seq, settled: 0, memory: t1.memoryRevision, ambient: 0,
    previousSeq: 0, previousSettled: 0, previousMemory: 0, previousAmbient: 0,
    inputDigest: 'in1', tasksDigest: 'tk1',
    projection: { privacy: 0, vault: false, radar: {}, tasks: {}, memory: {}, ambient: {} },
  }
  const lease1 = prepareRouterDelivery(db, t1, env, [{ messageId: seed.message.id, seq: seed.message.seq }], target1, undefined)!
  expect(startRouterDelivery(db, lease1, { sessionId: 's1', providerVersion: '1.0', model: 'neon', thought: 'medium' })).toBe(true)
  expect(confirmRouterDelivery(db, lease1, { processId: 'p1', processGeneration: 1, modelCallMs: 2001, contextTokens: 100 })).toBe(true)
  finishRouterDecision(db, t1, 2002, { status: 'completed', text: 'reply 1', fallback: false, timedOut: false })

  // Bypassed messages after previous.seq: deterministic /desktop user message + assistant reply.
  const bypassed = admitPrimaryMessage(db, sessionId, { localId: 'm2', text: '/desktop open settings', desktop: true }, {
    runEpoch: epoch, now: 3000, deterministic: true, desktop: true, maxPromptBytes: 12 * 1024 * 1024,
  })
  if (bypassed.result !== 'created') throw new Error('expected m2')
  insertTimelineMessage(db, {
    id: randomUUID(), sessionId, turnId: bypassed.turn.id, localId: null, role: 'assistant',
    text: 'Opened settings on desktop.', attachments: [], createdAtMs: 3100,
  })

  const extra = Array.from({ length: 42 }, () => randomUUID())
  for (const text of extra) insertTimelineMessage(db, { id: randomUUID(), sessionId, role: 'user', text, turnId: null,
    localId: null, attachments: [], createdAtMs: 3200 })

  // Next batch of 2 messages going to Router on non-seed turn.
  const b1 = admitPrimaryMessage(db, sessionId, { localId: 'm3', text: 'Batch item A' }, {
    runEpoch: epoch, now: 4000, deterministic: false, desktop: false, maxPromptBytes: 12 * 1024 * 1024,
  })
  const b2 = admitPrimaryMessage(db, sessionId, { localId: 'm4', text: 'Batch item B' }, {
    runEpoch: epoch, now: 4100, deterministic: false, desktop: false, maxPromptBytes: 12 * 1024 * 1024,
  })
  if (b1.result !== 'created' || b2.result !== 'created') throw new Error('expected batch')
  const claimed = claimScheduledTask(db, sessionId, 'router', epoch, 6000)!
  const previous = readRouterSession(db, sessionId)
  const snapshot = readTaskContext(db, claimed.task)
  const projected = projectRouterInput(db, claimed.task, snapshot, previous, 6000)
  const material = projected.material(false)

  expect(material.background.map((entry) => entry.text)).toEqual([
    '/desktop open settings', ...extra.slice(0, 19),
  ])
  const blocks = await routerSessionPrompt({
    snapshot, material, sessionId, seed: false, controlTargets: [], recall: false,
  })
  const texts = blocks.filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text').map((b) => b.text)
  expect(texts[0]).toContain('下面按顺序给出多条认证 origin 消息')
  expect(texts.join('\n')).toContain('/desktop open settings')
  expect(texts.join('\n')).not.toContain('Opened settings on desktop.')
  expect(texts.join('\n')).toContain('bypassed')
  insertRouterDecision(db, claimed.task, true, 6000)
  const lease = prepareRouterDelivery(db, claimed.task, env, projected.members, projected.target, readRouterBinding(db, sessionId))!
  expect(startRouterDelivery(db, lease, { sessionId: 's1', providerVersion: '1.0', model: 'neon', thought: 'medium' })).toBe(true)
  const { tool } = createRouterTools(db, claimed.task, { signal: new AbortController().signal, maxSettledOrder: snapshot.maxSettledOrder,
    opening: () => '', onMutation() {} })
  const read = (pointer: typeof material.omitted, cursor?: number) => tool({ name: 'recall_context', callId: randomUUID(), input: { pointer, cursor } })
  const pointer = material.omitted!
  const page = await read(pointer) as { entries: { seq: number }[]; nextCursor: number }
  expect(page.entries).toHaveLength(20)
  expect(page.entries[0]!.seq).toBe(pointer.fromSeq)
  const tail = await read(pointer, page.nextCursor)
  expect(tail).toMatchObject({ nextCursor: null, entries: extra.slice(-3).map((text) => ({ text: expect.stringContaining(text) })) })
  expect(await read({ ...pointer, sessionId: randomUUID() })).toHaveProperty('error')
  expect(await read({ ...pointer, watermark: pointer.watermark + 1 })).toHaveProperty('error')
})

it('R7: does not cold-rotate on large image attachments, high token count, or long idle gap', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-r7-test-')))
  try {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, 1)
    const epoch = randomUUID()
    const attachments = createAttachmentStore(db, dir)
    const cacheRoot = await prepareSessionCacheRoot(dir, 'router')
    const cache = createSessionCache(cacheRoot)
    const id = await cache.credential(undefined, true)
    const fakeCache = {
      router: cache,
      routerLimits: { idleMs: 1000, compactThresholdTokens: 30_000 },
      routerAvailable: () => true,
      begin: async () => ({ signal: new AbortController().signal, release() {} }),
      allowRouter: async () => true,
      identity: async () => id,
      registerRouterPrivacy() {},
      watchRouter: () => () => {},
      prune: async () => {},
    } as unknown as Parameters<typeof createRouterContinuation>[1]['cache']

    const m1 = admitPrimaryMessage(db, sessionId, { localId: 'r7-1', text: 'Initial' }, {
      runEpoch: epoch, now: 100, deterministic: false, desktop: false, maxPromptBytes: 12 * 1024 * 1024,
    })
    if (m1.result !== 'created') throw new Error('expected m1')
    const t1 = claimTask(db, sessionId, 'router', epoch, 2000)!
    insertRouterDecision(db, t1, true, 2000)

    const mcp = routerDigest(routerToolDeclarations)
    const digest = routerDigest(['fp', 'append', mcp])
    const continuation = createRouterContinuation(db, {
      cache: fakeCache,
      platform: { cwd: dir, backend: 'local', fingerprint: 'fp', available: () => true, systemPromptAppend: 'append' },
      attachments,
    })

    // Seed binding with high context tokens (95_000 > old 10_000 limit) and old timestamp (much older than 1000ms idleMs).
    const snapshot1 = readTaskContext(db, t1)
    await continuation(t1, snapshot1, new AbortController().signal, [], false, async ({ continuation: c }) => {
      c.beforePrompt({ sessionId: 'agy-r7', providerVersion: '1.0', model: 'neon', thought: 'medium', processId: 'p1', processGeneration: 1 })
      c.observeContext(95_000)
      c.captured({ outcome: 'completed', capture: 'read', expectedCalls: 1, basis: 'inclusive', acp: { input: 95_000, output: 100, read: 0, readConflict: false }, calls: [{ rowid: 1, callKey: 'k', model: 'neon', inputTotal: 95_000, inputMiss: 95_000, cacheRead: 0, output: 100, pairStatus: 'known', evidence: 'both' }] })
      c.storageResult?.(true)
      c.settled(true, true)
      return 'completed'
    })
    finishRouterDecision(db, t1, 2001, { status: 'completed', text: 'ok', fallback: false, timedOut: false })
    db.prepare('UPDATE session_bindings SET last_model_call_ms = 1 WHERE router_id = ?').run(sessionId)

    // Upload a large PNG image attachment (> 50 KB) and send Turn 2.
    const pngHeader = Buffer.alloc(33)
    Buffer.from('89504e470d0a1a0a', 'hex').copy(pngHeader, 0)
    pngHeader.writeUInt32BE(13, 8)
    pngHeader.write('IHDR', 12, 'latin1')
    pngHeader.writeUInt32BE(100, 16)
    pngHeader.writeUInt32BE(100, 20)
    const bigPng = await attachments.upload('big.png', Buffer.concat([pngHeader, randomBytes(60_000)]), 'image/png')
    const m2 = admitPrimaryMessage(db, sessionId, { localId: 'r7-2', text: 'Look at this image', attachmentIds: [bigPng.id] }, {
      runEpoch: epoch, now: 500_000, deterministic: false, desktop: false, maxPromptBytes: 12 * 1024 * 1024,
    })
    if (m2.result !== 'created') throw new Error('expected m2')
    const t2 = claimTask(db, sessionId, 'router', epoch, 502_000)!
    insertRouterDecision(db, t2, true, 502_000)

    const before = readRouterBinding(db, sessionId)!
    const checkpoint = readRouterSession(db, sessionId)
    expect(await continuation(t2, readTaskContext(db, t2), new AbortController().signal, [], false,
      async () => 'router_vps_purging')).toBe('router_vps_purging')
    expect(readRouterBinding(db, sessionId)).toMatchObject({ homeScope: before.homeScope, status: 'ready',
      storageConfirmed: before.storageConfirmed, sessionId: before.sessionId, processId: before.processId })
    expect(readRouterSession(db, sessionId)).toEqual(checkpoint)
    let resumedId: string | undefined
    await continuation(t2, readTaskContext(db, t2), new AbortController().signal, [], false, async ({ continuation: c }) => {
      resumedId = c.scope.sessionId
      c.beforePrompt({ sessionId: 'agy-r7', providerVersion: '1.0', model: 'neon', thought: 'medium', processId: 'p2', processGeneration: 2 })
      c.observeContext(96_000)
      c.captured({ outcome: 'completed', capture: 'read', expectedCalls: 1, basis: 'inclusive', acp: { input: 96_000, output: 100, read: 0, readConflict: false }, calls: [{ rowid: 2, callKey: 'k2', model: 'neon', inputTotal: 96_000, inputMiss: 1000, cacheRead: 95_000, output: 100, pairStatus: 'known', evidence: 'both' }] })
      c.storageResult?.(true)
      c.settled(true, true)
      return 'completed'
    })
    finishRouterDecision(db, t2, 502_001, { status: 'completed', text: 'ok2', fallback: false, timedOut: false })
    expect(resumedId).toBe('agy-r7')
    expect(readRouterBinding(db, sessionId)?.status).toBe('ready')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('P1-8: backfills intervening messages up to batch leader seq without duplicating batched user origins', () => {
  using db = openDatabase(':memory:')
  const sessionId = initializePrimary(db, 1)
  const epoch = randomUUID()
  const seed = admitPrimaryMessage(db, sessionId, { localId: 'p18-1', text: 'First turn' }, {
    runEpoch: epoch, now: 100, deterministic: false, desktop: false, maxPromptBytes: 12 * 1024 * 1024,
  })
  if (seed.result !== 'created') throw new Error('expected seed')
  const t1 = claimTask(db, sessionId, 'router', epoch, 2000)!
  insertRouterDecision(db, t1, true, 2000)
  const env = { account: randomUUID(), credential: 'anonymous', backend: 'local', cwd: '/tmp/router-empty', digest: 'policy', mcp: 'coord' }
  const target1 = {
    seq: seed.message.seq, settled: 0, memory: t1.memoryRevision, ambient: 0,
    previousSeq: 0, previousSettled: 0, previousMemory: 0, previousAmbient: 0,
    inputDigest: 'in1', tasksDigest: 'tk1',
    projection: { privacy: 0, vault: false, radar: {}, tasks: {}, memory: {}, ambient: {} },
  }
  const lease1 = prepareRouterDelivery(db, t1, env, [{ messageId: seed.message.id, seq: seed.message.seq }], target1, undefined)!
  expect(startRouterDelivery(db, lease1, { sessionId: 's1', providerVersion: '1.0', model: 'neon', thought: 'medium' })).toBe(true)
  expect(confirmRouterDelivery(db, lease1, { processId: 'p1', processGeneration: 1, modelCallMs: 2001, contextTokens: 100 })).toBe(true)
  finishRouterDecision(db, t1, 2002, { status: 'completed', text: 'reply 1', fallback: false, timedOut: false })

  // Batch member 1 at seq N, intervening assistant message at seq N+1, batch member 2 (leader) at seq N+2.
  const b1 = admitPrimaryMessage(db, sessionId, { localId: 'p18-b1', text: 'Batch head' }, {
    runEpoch: epoch, now: 4000, deterministic: false, desktop: false, maxPromptBytes: 12 * 1024 * 1024,
  })
  insertTimelineMessage(db, {
    id: randomUUID(), sessionId, turnId: null, localId: null, role: 'assistant',
    text: 'Intervening worker reply at N+1', attachments: [], createdAtMs: 4050,
  })
  const b2 = admitPrimaryMessage(db, sessionId, { localId: 'p18-b2', text: 'Batch tail' }, {
    runEpoch: epoch, now: 4100, deterministic: false, desktop: false, maxPromptBytes: 12 * 1024 * 1024,
  })
  if (b1.result !== 'created' || b2.result !== 'created') throw new Error('expected batch')
  const claimed = claimScheduledTask(db, sessionId, 'router', epoch, 6000)!
  const previous = readRouterSession(db, sessionId)
  const snapshot = readTaskContext(db, claimed.task)
  const material = projectRouterInput(db, claimed.task, snapshot, previous, 6000).material(false)

  expect(material.background.map((entry) => entry.text)).toEqual([])
})
