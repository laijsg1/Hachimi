import { once } from 'node:events'
import { chmod, mkdtemp, rm, symlink } from 'node:fs/promises'
import { request } from 'node:http'
import { connect as tls } from 'node:tls'
import { createServer } from 'node:net'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { isAllowedRouterWireTool } from '../src/acp/scoped-router.ts'
import { openDatabase } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readRouterIntentInput } from '../src/db/router-intent-input.ts'
import { claimTask, findTask } from '../src/db/primary-tasks.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createRouterCoordServer } from '../src/services/router-coord-server.ts'
import { registerMacProxyReader } from '../src/security/outbound-proxy.ts'
import { socketRouterModel } from '../src/services/router-model-socket.ts'
import { connectProxyFixture } from './support/connect-proxy.ts'
import { serveTls, tlsFixture } from './support/tls.ts'
import { createRouterTools } from '../src/services/router-tools.ts'

function routerFixture(db: ReturnType<typeof openDatabase>) {
  const sessionId = initializePrimary(db, 1)
  const origin = { now: 1, runEpoch: 'epoch', desktop: false, maxPromptBytes: 10_000 }
  admitPrimaryMessage(db, sessionId, { localId: 'first', text: 'work' }, { ...origin, deterministic: true })
  const worker = claimTask(db, sessionId, 'worker', 'epoch', 2)!
  admitPrimaryMessage(db, sessionId, { localId: 'second', text: 'Stop the worker' }, { ...origin, deterministic: false })
  const router = claimTask(db, sessionId, 'router', 'epoch', 1002)!
  return { router, worker }
}

function rpcClient(url: string, authorization: string) {
  let nextId = 0
  return (method: string, params?: unknown, id: number | null = ++nextId, headers?: Record<string, string>) => fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization, ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', ...(id !== null && { id }), method, params }),
  })
}

async function handshake(rpc: ReturnType<typeof rpcClient>) {
  const hello = await rpc('initialize', { protocolVersion: '2025-11-25' })
  expect(await hello.json()).toMatchObject({ result: { protocolVersion: '2025-11-25', serverInfo: { name: 'hachimi_coord' } } })
  expect((await rpc('notifications/initialized', undefined, null)).status).toBe(202)
}

it('requires exact loopback headers and a live round, then fences single-use control and revokes on cancellation', async () => {
  using db = openDatabase(':memory:')
  const { router, worker } = routerFixture(db)
  const server = await createRouterCoordServer()
  const controller = new AbortController()
  const signal = controller.signal
  const applied = vi.fn()
  const tools = createRouterTools(db, router, { signal, maxSettledOrder: 0, onMutation: applied, opening: () => '',
    source: readRouterIntentInput(db, router) })
  const issued = server.issue(router, signal, tools.live, tools.tool, () => controller.abort())
  const token = issued.server.headers[0]!.value
  const rpc = rpcClient(issued.server.url, token)
  const call = { name: 'stop_worker', arguments: { expectedTurnId: worker.id, expectedGeneration: 1 } }
  try {
    expect((await rpc('tools/call', call)).status).toBe(400)
    expect((await rpc('initialize', {}, 1, { origin: 'http://127.0.0.1' })).status).toBe(403)
    expect((await rpc('initialize', {}, 1, { authorization: 'Bearer unrelated' })).status).toBe(401)
    const headersStatus = (headers: string[]) => new Promise<number | undefined>((resolve, reject) => {
      const transport = request(issued.server.url, { method: 'POST', headers },
        (response) => { response.resume(); resolve(response.statusCode) })
      transport.on('error', reject)
      transport.end()
    })
    const authority = new URL(issued.server.url)
    expect(await headersStatus(['Host', 'localhost:' + authority.port, 'Authorization', token])).toBe(403)
    expect(await headersStatus(['Host', authority.host, 'Authorization', token, 'Authorization', token])).toBe(401)
    expect((await fetch(issued.server.url, { method: 'POST', headers: {
      'content-type': 'application/json', authorization: token,
    }, body: 'x'.repeat(65537) })).status).toBe(413)
    const discover = await rpc('server/discover', {}, 9)
    expect(discover.status).toBe(200)
    expect(await discover.json()).toMatchObject({ id: 9, error: { code: -32601 } })
    await handshake(rpc)
    for (const method of ['resources/list', 'resources/read', 'prompts/list', 'prompts/get']) {
      const response = await rpc(method)
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: { message: 'router_method_unknown' } })
    }
    expect((await rpc('notifications/roots/list_changed', {}, null)).status).toBe(202)
    const listed = await (await rpc('tools/list')).json()
    expect(listed.result.tools.map(({ name }: { name: string }) => name)).toEqual([
      'list_workers', 'recall_context', 'dispatch_worker', 'stop_worker', 'steer_worker', 'append_worker', 'open_task_thread', 'read_task_thread', 'reply_task_thread', 'settle_task_thread_checkin', 'memory', 'show_card',
    ])
    expect(listed.result.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'open_task_thread', annotations: { readOnlyHint: false } }),
      expect.objectContaining({ name: 'read_task_thread', annotations: { readOnlyHint: true } }),
      expect.objectContaining({ name: 'reply_task_thread', annotations: { readOnlyHint: false } }),
      expect.objectContaining({ name: 'settle_task_thread_checkin', annotations: { readOnlyHint: false } }),
      expect.objectContaining({ name: 'show_card', annotations: { readOnlyHint: true } }),
    ]))
    expect((await rpc('tools/call', { name: 'mount_desktop' })).status).toBe(400)
    const first = await (await rpc('tools/call', call, 101)).json()
    const replay = await (await rpc('tools/call', call, 101)).json()
    expect(replay).toEqual(first)
    expect(JSON.parse(first.result.content[0].text)).toEqual({ turnId: worker.id, generation: 1, status: 'cancelling' })
    const conflict = await (await rpc('tools/call', { ...call, arguments: { ...call.arguments, expectedGeneration: 2 } }, 101)).json()
    expect(conflict.result.isError).toBe(true)
    expect(applied).toHaveBeenCalledTimes(1)
    expect(findTask(db, worker.id)?.executionStatus).toBe('cancelling')
    db.prepare("UPDATE turns SET run_epoch = 'changed' WHERE id = ?").run(router.id)
    expect((await rpc('tools/call', call, 101)).status).toBe(401)
    expect(controller.signal.aborted).toBe(true)
  } finally {
    controller.abort()
    await server.close()
  }
})

it('revokes the round when an HTTP client disconnects during a pending coordination request', async () => {
  using db = openDatabase(':memory:')
  const { router, worker } = routerFixture(db)
  const server = await createRouterCoordServer()
  const controller = new AbortController()
  const entered = Promise.withResolvers<void>()
  const verification = Promise.withResolvers<unknown>()
  const applied = vi.fn()
  const tools = createRouterTools(db, router, { signal: controller.signal, maxSettledOrder: 0, onMutation: applied, opening: () => '',
  })
  const issued = server.issue(router, controller.signal, tools.live, async (call) => { entered.resolve(); await verification.promise; return tools.tool(call) }, () => controller.abort())
  const { url, headers } = issued.server
  const token = headers[0]!.value
  try {
    const rpc = rpcClient(url, token)
    await handshake(rpc)
    expect((await rpc('tools/list')).status).toBe(200)
    const transport = request(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: token } })
    transport.on('error', () => {})
    transport.end(JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'tools/call',
      params: { name: 'stop_worker', arguments: { expectedTurnId: worker.id, expectedGeneration: 1 } } }))
    await entered.promise
    transport.destroy()
    await expect.poll(() => controller.signal.aborted).toBe(true)
    verification.resolve({ intent: 'stop', targetTurnId: worker.id, expectedGeneration: 1, instruction: null })
    expect((await rpcClient(url, token)('tools/list')).status).toBe(401)
    expect(applied).not.toHaveBeenCalled()
    expect(findTask(db, worker.id)?.executionStatus).toBe('running')
  } finally {
    controller.abort()
    await server.close()
  }
})

async function unixFixture(connection: (socket: Socket) => void) {
  const directory = await mkdtemp(join(tmpdir(), 'coord-'))
  const path = join(directory, 'r.sock')
  const peers = new Set<Socket>()
  const server = createServer((socket) => {
    peers.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => peers.delete(socket))
    connection(socket)
  }).listen(path)
  await once(server, 'listening')
  await chmod(path, 0o600)
  return { directory, path, async close() {
    for (const peer of peers) peer.destroy()
    const closed = once(server, 'close')
    server.close()
    await closed
    await rm(directory, { recursive: true, force: true })
  } }
}

function readLines(socket: Socket, receive: (line: string) => void) {
  let pending = ''
  socket.setEncoding('utf8').on('data', (chunk: string) => {
    pending += chunk
    let end: number
    while ((end = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, end)
      pending = pending.slice(end + 1)
      receive(line)
    }
  })
}

it('streams v2 structured context, awaits tools, and drains a large result while accepting v1 and v2 response frames', async () => {
  const entered = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<string>()
  const prompt = Promise.withResolvers<unknown>()
  const result = Promise.withResolvers<unknown>()
  const peer = Promise.withResolvers<Socket>()
  const socket = await unixFixture((connection) => {
    peer.resolve(connection)
    let received = false
    readLines(connection, (line) => {
      if (!received) {
        received = true
        prompt.resolve(JSON.parse(line))
        connection.write('{"type":"text","text":"part"}\n{"version":2,"type":"tool","name":"list_')
        connection.write('workers","callId":"one","input":{}}\n')
        connection.pause()
      } else {
        result.resolve(JSON.parse(line))
        connection.write('{"version":2,"type":"text","text":" two"}\n{"type":"done"}\n')
      }
    })
  })
  const text = vi.fn()
  const tool = vi.fn(() => { entered.resolve(); return finish.promise })
  try {
    const run = socketRouterModel(socket.path)({
      usage: { role: 'router' as const, origin: 'router_coord' as const }, userText: 'test', context: { blocks: [{ type: 'text', text: 'context' }], replyTo: {
        id: 'quote', turnId: 'turn', role: 'assistant', previewText: 'related',
      } },
      attachmentIds: [], signal: AbortSignal.timeout(5000), text, tool,
    })
    expect(await prompt.promise).toMatchObject({ version: 2, context: { blocks: [{ text: 'context' }], replyTo: { id: 'quote' } } })
    await entered.promise
    expect(tool).toHaveBeenCalledExactlyOnceWith({ name: 'list_workers', callId: 'one', input: {} })
    const large = '回'.repeat(150_000)
    finish.resolve(large)
    await new Promise<void>((resolve) => setImmediate(resolve))
    const connection = await peer.promise
    expect(connection.isPaused()).toBe(true)
    connection.resume()
    expect(await result.promise).toEqual({ version: 2, type: 'tool_result', callId: 'one', result: large })
    expect(await run).toBe('completed')
    expect(text.mock.calls).toEqual([['part'], [' two']])
  } finally { await socket.close() }
})

it('rejects writable socket paths and aliases of execution sockets before opening a connection', async () => {
  const connect = vi.fn()
  const socket = await unixFixture(connect)
  const alias = join(socket.directory, 'alias')
  const input = { usage: { role: 'router' as const, origin: 'router_coord' as const }, userText: 'test', attachmentIds: [], signal: AbortSignal.timeout(2000), text() {}, tool() {} }
  try {
    await symlink(socket.path, alias)
    expect(await socketRouterModel(alias, [socket.path])(input)).toBe('failed')
    await chmod(socket.directory, 0o770)
    expect(await socketRouterModel(socket.path)(input)).toBe('failed')
    await chmod(socket.directory, 0o700)
    await chmod(socket.path, 0o620)
    expect(await socketRouterModel(socket.path)(input)).toBe('failed')
    expect(connect).not.toHaveBeenCalled()
  } finally { await socket.close() }
})

it.each(['oversized line', 'oversized stream', 'disconnected tool'])('bounds socket reads and asynchronous work for %s', async (mode) => {
  const text = vi.fn()
  const accepted = Promise.withResolvers<Socket>()
  const socket = await unixFixture((peer) => {
    accepted.resolve(peer)
    readLines(peer, () => {
      if (mode === 'oversized line') peer.write('x'.repeat(128 * 1024 + 1) + '\n')
      if (mode === 'oversized stream') peer.write((JSON.stringify({ type: 'text', text: 'x'.repeat(60000) }) + '\n').repeat(10))
      if (mode === 'disconnected tool') peer.write('{"type":"tool","name":"list_workers","callId":"hung","input":{}}\n')
    })
  })
  try {
    const tool = vi.fn(async () => {
      const peer = await accepted.promise
      peer.destroy()
      return new Promise(() => {})
    })
    expect(await socketRouterModel(socket.path)({
      usage: { role: 'router' as const, origin: 'router_coord' as const }, userText: 'test', attachmentIds: [], signal: AbortSignal.timeout(2000), text, tool,
    })).toBe('interrupted_unknown')
    if (mode === 'disconnected tool') expect(tool).toHaveBeenCalledOnce()
    if (mode === 'oversized line') expect(text).not.toHaveBeenCalled()
  } finally { await socket.close() }
})

it('cascades authenticated Router CONNECT requests to the system proxy and preserves TLS', async () => {
  const target = await serveTls((_req, res) => res.end('router tunnel'))
  const upstream = await connectProxyFixture(target.port)
  const key = 'fixture-router-key'
  const coord = await createRouterCoordServer({ proxyKey: key })
  const authorization = 'Basic ' + Buffer.from('router:' + key).toString('base64')
  function tunnel(authority: string) {
    return new Promise<Socket>((resolve, reject) => {
      const incoming = request({ host: '127.0.0.1', port: coord.port, method: 'CONNECT', path: authority,
        headers: { 'proxy-authorization': authorization }, signal: AbortSignal.timeout(2000) })
      incoming.once('error', reject)
      incoming.once('connect', (_res, socket: Socket) => resolve(socket))
      incoming.end()
    })
  }
  try {
    vi.stubEnv('https_proxy', upstream.url)
    vi.stubEnv('NO_PROXY', '')
    vi.stubEnv('no_proxy', '')
    for (const authority of ['antigravity.google:443', 'auth.antigravity.google:443', 'dl.google.com:443']) {
      const socket = tls({ socket: await tunnel(authority), servername: 'mcp.test', ca: tlsFixture.cert })
      try {
        await once(socket, 'secureConnect')
        expect(socket.authorized).toBe(true)
      } finally { socket.destroy() }
    }
    await expect(tunnel('google.com.attacker.test:443')).rejects.toThrow()
    await expect(tunnel('dl.google.com:80')).rejects.toThrow()
    expect(upstream.requests).toEqual(['antigravity.google:443', 'auth.antigravity.google:443', 'dl.google.com:443']
      .map((authority) => ({ authority, authorization: undefined })))
    vi.stubEnv('HACHIMI_ISOLATED', '1')
    await expect(tunnel('dl.google.com:443')).rejects.toThrow()
    expect(upstream.requests).toHaveLength(3)
    if (process.platform === 'darwin') {
      const upstreamPort = new URL(upstream.url).port
      const previous = registerMacProxyReader(() => 'HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : ' + upstreamPort + '\n')
      try {
        vi.stubEnv('HACHIMI_ISOLATED', '')
        vi.stubEnv('https_proxy', '')
        vi.stubEnv('HTTPS_PROXY', '')
        vi.stubEnv('http_proxy', '')
        vi.stubEnv('HTTP_PROXY', '')
        vi.stubEnv('all_proxy', '')
        vi.stubEnv('ALL_PROXY', '')
        const socket = tls({ socket: await tunnel('dl.google.com:443'), servername: 'mcp.test', ca: tlsFixture.cert })
        try {
          await once(socket, 'secureConnect')
          expect(socket.authorized).toBe(true)
        } finally { socket.destroy() }
        expect(upstream.requests).toHaveLength(4)
      } finally {
        registerMacProxyReader(previous)
      }
    }
  } finally {
    vi.unstubAllEnvs()
    await Promise.all([coord.close(), upstream.close(), target.close()])
  }
})

it.each(['get_mcp_tool_schema', 'call_mcp_tool'])('accepts %s with the Router memory identity on ACP', name => {
  expect(isAllowedRouterWireTool(name, { ServerName: 'hachimi_coord', ToolName: 'memory' })).toBe(true)
  expect(isAllowedRouterWireTool(name, { ServerName: 'hachimi_memory', ToolName: 'memory' })).toBe(false)
})
