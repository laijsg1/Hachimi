import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { Agent, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { expect, it } from 'vitest'
import type { RouterActivation } from '../src/acp/router-cache-scope.ts'
import { scopedRouterInput, zeroToolPrompt } from '../src/acp/scoped-router.ts'
import { routerRoundWire } from '../src/acp/router-round-wire.ts'
import { createRouterCoordServer } from '../src/services/router-coord-server.ts'
import { createRouterTools } from '../src/services/router-tools.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask } from '../src/db/primary-tasks.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { confirmRouterDelivery, prepareRouterDelivery, readRouterSession, startRouterDelivery } from '../src/db/router-sessions.ts'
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
    const cwd = join(root, 'router-empty')
    await mkdir(cwd, { mode: 0o555 })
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
  const readback = createRouterReadback(db, { sessionId, watermarkSeq: message.seq, maxSettledOrder: 0 }, () => valid)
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
