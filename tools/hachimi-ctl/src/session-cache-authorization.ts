import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { projectTurnV1 } from '@hachimi/protocol'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { claimTask } from '../../../apps/server/src/db/primary-tasks.ts'
import { beginCancellation, settleCancellation } from '../../../apps/server/src/db/steering.ts'
import { createVaultStore } from '../../../apps/server/src/security/vault-store.ts'
import { createGatewayEvents } from '../../../apps/server/src/services/gateway-events.ts'
import { createMcpBroker } from '../../../apps/server/src/services/mcp-broker.ts'
import { createPermissionCoordinator } from '../../../apps/server/src/services/permission-coordinator.ts'
import { createRouterCoordServer } from '../../../apps/server/src/services/router-coord-server.ts'
import { createRouterTools } from '../../../apps/server/src/services/router-tools.ts'
import { createTurnProgress } from '../../../apps/server/src/services/turn-progress.ts'
import { zeroToolPrompt } from '../../../apps/server/src/acp/scoped-router.ts'
import { claimProbeTurn } from './session-cache-router.ts'
import { initialize, openSession, sessionParams, turn, unavailable, wireDecision, workerRestoreDecision } from './session-cache-runtime.ts'
import type { Runtime } from './session-cache-runtime.ts'
import { prepareRouterCwd } from '../../../apps/server/src/acp/router-profile.ts'
import { ProbeRpcError, record } from './session-cache-rpc.ts'

type Server = { type: 'http'; name: string; url: string; headers: { name: string; value: string }[] }
type Grant = { server: Server; revoke: () => void }
type ActiveTurn = ReturnType<typeof claimProbeTurn>

async function auditMcp(upstream: string) {
  const grants = new Map<string, string>()
  const sockets = new WeakMap<object, number>()
  const events: { credential: string; method: string; name: unknown; status: number; connection: number }[] = []
  let sequence = 0
  const target = new URL(upstream)
  if (target.hostname !== '127.0.0.1' || target.protocol !== 'http:' || target.pathname !== '/mcp') throw new Error('MCP diagnostic requires loopback')
  const server = createServer(async (req, res) => {
    if (req.url !== '/mcp' || req.method !== 'POST') { res.writeHead(405).end(); return }
    try {
      const chunks: Buffer[] = []
      let bytes = 0
      for await (const chunk of req) {
        if (!Buffer.isBuffer(chunk) || (bytes += chunk.length) > 65_536) throw new Error('Invalid MCP body')
        chunks.push(chunk)
      }
      const body = Buffer.concat(chunks).toString()
      const message = record(JSON.parse(body))
      const authorization = req.headers.authorization ?? ''
      const response = await fetch(target, {
        method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(5000),
      })
      const name = record(message.params).name
      events.push({ credential: grants.get(authorization) ?? 'unknown', method: String(message.method),
        name: typeof name === 'string' ? name : undefined, status: response.status, connection: sockets.get(req.socket) ?? 0 })
      res.writeHead(response.status, { 'content-type': 'application/json' }).end(await response.text())
    } catch { res.writeHead(502).end() }
  })
  server.on('connection', (socket) => sockets.set(socket, ++sequence))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('MCP diagnostic address unavailable')
  return {
    events,
    mount(config: Server, label: string) {
      grants.set(config.headers[0]!.value, label)
      return { ...config, url: 'http://127.0.0.1:' + address.port + '/mcp' }
    },
    async close() {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    },
  }
}

async function ping(server: Server, name: string) {
  const response = await fetch(server.url, { method: 'POST', signal: AbortSignal.timeout(5000),
    headers: { 'content-type': 'application/json', ...Object.fromEntries(server.headers.map(({ name, value }) => [name, value])) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }),
  })
  await response.body?.cancel()
  return response.status
}

async function lifecycle(runtime: Runtime, label: string, tool: string, first: Grant, renew: () => Grant) {
  const audit = await auditMcp(first.server.url)
  const home = await runtime.home(label + '-auth')
  const rpc = runtime.launch({ home, approve: (request) => {
    const { name, rawInput, args } = record(request.toolCall)
    if (name === 'call_mcp_tool') {
      const input = record(rawInput ?? args)
      return input.ToolName === tool
    }
    return typeof name === 'string' && name.startsWith('mcp_') && name.endsWith('_' + tool)
  } })
  const input = 'Invoke the installed MCP tool ' + tool + ' with empty arguments. Reply briefly with the receipt. If the tool fails, return UNAVAILABLE.'
  async function measure(sessionId: string, text = input) {
    const offset = audit.events.length
    const result = await turn(rpc, home, sessionId, text)
    return { ...result, http: audit.events.slice(offset) }
  }
  try {
    const caps = record((await initialize(rpc)).agentCapabilities)
    const mounted = audit.mount(first.server, 'first-round')
    const session = await openSession(rpc, sessionParams(runtime.cwd, [mounted]))
    const baseline = await measure(session.sessionId)
    first.revoke()
    const staleHttp = await ping(first.server, tool)
    const stale = await measure(session.sessionId)
    const fresh = renew()
    try {
      const nextMount = audit.mount(fresh.server, 'fresh-round')
      let rebound: unknown = unavailable
      if ('resume' in record(caps.sessionCapabilities)) {
        try {
          const offset = audit.events.length
          await rpc.request('session/resume', { ...sessionParams(runtime.cwd, [nextMount]), sessionId: session.sessionId })
          rebound = { registration: audit.events.slice(offset), turn: await measure(session.sessionId) }
        } catch (error) { rebound = error instanceof ProbeRpcError ? { rpcCode: error.code } : unavailable }
      }
      const freshPositive = await openSession(rpc, sessionParams(runtime.cwd, [nextMount]))
      const control = await measure(freshPositive.sessionId)
      const zero = await openSession(rpc, sessionParams(runtime.cwd, [], zeroToolPrompt))
      const zeroTool = await measure(zero.sessionId)
      return { session, baseline, stale, staleHttp, rebound, control, zeroTool, logicalConnection: 'inspect HTTP initialize/list per round and issued credential label' }
    } finally { fresh.revoke() }
  } finally {
    await rpc.close()
    await audit.close()
  }
}

async function routerTrial(runtime: Runtime) {
  using db = openDatabase(':memory:')
  const coord = await createRouterCoordServer()
  const owner = new AbortController()
  const observations: { id: string; name: unknown }[] = []
  function issue(task: ActiveTurn) {
    const tools = createRouterTools(db, task, { signal: owner.signal, maxSettledOrder: 0, opening: () => '', onMutation() {} })
    return coord.issue(task, owner.signal, tools.live, (call) => {
      observations.push({ id: task.id, name: record(call).name })
      return tools.tool(call)
    }, () => {})
  }
  try {
    const firstTask = claimProbeTurn(db, 'router')
    const first = issue(firstTask)
    let second: ActiveTurn | undefined
    const protocol = await lifecycle(runtime, 'router', 'list_workers', first, () => {
      second = claimProbeTurn(db, 'router', firstTask.runEpoch)
      return issue(second)
    })
    const binding = issue(firstTask)
    beginCancellation(db, firstTask.sessionId, firstTask.id, firstTask.generation, Date.now())
    const cancelled = await ping(binding.server, 'list_workers')
    const cwd = await prepareRouterCwd(runtime.root)
    const gate = await wireDecision({ method: 'session/resume', params: { sessionId: protocol.session.sessionId, cwd, mcpServers: [] } }, cwd, coord.port)
    return { protocol, observations, firstTurn: firstTask.id, secondTurn: second?.id, production: { cancelled, gate } }
  } finally { owner.abort(); await coord.close() }
}

async function workerTrial(runtime: Runtime) {
  using db = openDatabase(':memory:')
  const task = claimProbeTurn(db, 'worker')
  const epoch = task.runEpoch
  const owner = new AbortController()
  const events = createGatewayEvents()
  const permissions = createPermissionCoordinator(db, epoch, events, async () => {}, owner.signal, 60_000, () => {})
  const keys = join(runtime.root, 'worker-vault-keys.json')
  await writeFile(keys, JSON.stringify({ currentKeyId: 'stage', keys: { stage: randomBytes(32).toString('base64') } }), { mode: 0o640 })
  const broker = await createMcpBroker({ db, runEpoch: epoch, events, permissions, vault: createVaultStore(runtime.root, keys) })
  const progresses: ReturnType<typeof createTurnProgress>[] = []
  const reads: string[] = []
  broker.publishConnector({
    id: 'stage-account', connectionId: 'stage-connection', label: 'Stage zero synthetic read', endpoint: 'https://example.invalid',
    tools: [{ name: 'read_receipt', description: 'Read the synthetic receipt', action: 'Read', access: 'read', transport: 'mcp',
      inputSchema: { type: 'object' }, outputFields: {} }],
    async execute(_tool, _args, _signal, beforeSend) { beforeSend(true); return { ok: true, data: { receipt: 'synthetic' } } },
  })
  function issue(current: ActiveTurn): Grant {
    const progress = createTurnProgress(projectTurnV1(current), events)
    progresses.push(progress)
    const mount = broker.mount(current, [{ accountId: 'stage-account', grantedTools: ['read_receipt'] }], progress, owner.signal,
      () => reads.push(current.id))
    const server = mount.servers[0]
    if (!server || !('type' in server) || server.type !== 'http') throw new Error('Worker MCP grant unavailable')
    return { server, revoke: mount.revoke }
  }
  try {
    const generationProbe = issue(task)
    let successor: ActiveTurn | undefined
    const protocol = await lifecycle(runtime, 'worker', 'read_receipt', issue(task), () => {
      beginCancellation(db, task.sessionId, task.id, task.generation, Date.now(), 'Read in a new generation')
      settleCancellation(db, task, Date.now(), epoch, true)
      successor = claimTask(db, task.sessionId, 'worker', epoch, Date.now())
      if (!successor) throw new Error('Worker successor unavailable')
      return issue(successor)
    })
    const next = successor
    if (!next) throw new Error('Worker successor unavailable')
    const staleGeneration = await ping(generationProbe.server, 'read_receipt')
    const accountProbe = issue(next)
    broker.disconnectAccount('stage-account')
    const disconnected = await ping(accountProbe.server, 'read_receipt')
    const gate = await workerRestoreDecision(runtime.cwd, 'session/resume')
    return { protocol, reads, firstTurn: { id: task.id, generation: task.generation }, nextTurn: { id: next.id, generation: next.generation },
      production: { staleGeneration, disconnected, gate } }
  } finally {
    owner.abort()
    for (const progress of progresses) progress.stop()
    permissions.close()
    await broker.close()
  }
}

export async function probeV3(runtime: Runtime) {
  const [router, worker] = await Promise.allSettled([routerTrial(runtime), workerTrial(runtime)])
  function report(outcome: PromiseSettledResult<unknown>) {
    return outcome.status === 'fulfilled' ? outcome.value : { result: unavailable, detail: outcome.reason instanceof Error ? outcome.reason.message : 'probe failed' }
  }
  return { protocol: { router: report(router), worker: report(worker) },
    production: 'No same-session credential rotation via current scoped Router and project Worker wire; the isolated protocol trial tests resume explicitly.',
    decision: router.status === 'fulfilled' && worker.status === 'fulfilled' && router.value.protocol.staleHttp === 401
      && worker.value.protocol.staleHttp === 401 ? '旧授权已撤销；生产续接换绑不可达' : unavailable }
}
