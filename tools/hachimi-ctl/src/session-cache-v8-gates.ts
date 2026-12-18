import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { macRouterProfile, prepareRouterCwd, readRouterPromptBody, routerAgentDefinition, routerGatePath, routerHooksConfig } from '../../../apps/server/src/acp/router-profile.ts'
import { routerAgentName, routerLaunchArgs, routerToolName, zeroToolPrompt } from '../../../apps/server/src/acp/scoped-router.ts'
import { createRouterCoordServer, type RouterCoordObserver } from '../../../apps/server/src/services/router-coord-server.ts'
import { createRouterTools } from '../../../apps/server/src/services/router-tools.ts'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { claimProbeTurn } from './session-cache-router.ts'
import { record } from './session-cache-rpc.ts'
import { initialize, openSession, sessionParams, turn as runRpcTurn, type Runtime } from './session-cache-runtime.ts'
import { snapshotDatabase, type Experiment } from './session-cache-v8-evidence.ts'
import { classifyHook } from './session-cache-v8-verdicts.ts'
import type { CheckStatus } from './session-cache-v8-harness.ts'
import { runIsolatedCommand } from './isolated-process.ts'

export async function check2(config: Experiment) {
  const { runtime, signal } = config
  const dir = await realpath(await mkdtemp(join(runtime.root, 'late-call-')))
  const key = randomBytes(32).toString('hex')
  const macMode = process.platform === 'darwin'
  const coordEvents: Parameters<RouterCoordObserver>[0][] = []
  const dbPath = join(dir, 'gateway.sqlite')
  using memDb = openDatabase(dbPath)
  let coord: Awaited<ReturnType<typeof createRouterCoordServer>> | undefined
  let home: string | undefined
  let rpc: ReturnType<Runtime['launch']> | undefined
  try {
    coord = await createRouterCoordServer({
      proxyKey: key, localMode: macMode, observe: (event) => coordEvents.push(event),
    })
    const mac = macMode ? await macRouterProfile({
      dataDir: dir, sourceHome: runtime.source, executable: runtime.executable, port: coord.port, proxyKey: key,
    }) : undefined
    const cwd = mac?.cwd ?? await prepareRouterCwd(dir)
    home = mac ? join(dir, 'router-home') : await runtime.home('v8-late-call')
    const launch = await mac?.prepare()
    if (!mac) {
      await mkdir(join(home, '.gemini/config/agents'), { recursive: true, mode: 0o700 })
      await writeFile(join(home, '.gemini/config/agents/' + routerAgentName + '.md'), routerAgentDefinition(), { mode: 0o400 })
      await writeFile(join(home, '.gemini/config/hooks.json'), routerHooksConfig(realpathSync(process.execPath), routerGatePath()), { mode: 0o400 })
    }
    const args = routerLaunchArgs('coord', { mac: macMode })
    rpc = runtime.launch({
      ...launch, args, cwd, home,
      approve: (request) => {
        const { name } = record(request.toolCall)
        return typeof name === 'string' && routerToolName.test(name)
      },
    })
    let disconnected = false
    const conn = coord.openConnection('v8-late-call', () => { disconnected = true })
    await initialize(rpc)
    const session = await openSession(rpc, sessionParams(cwd, [conn.server], readRouterPromptBody()))

    config.measurements.negotiation = { model: session.negotiated, thoughtLevel: session.thoughtLevel }
    const task1 = claimProbeTurn(memDb, 'router')
    const ac1 = new AbortController()
    const tools1 = createRouterTools(memDb, task1, { signal: ac1.signal, maxSettledOrder: 0, opening: () => '', onMutation: () => {} })
    const lease1 = conn.attachTurn(task1, ac1.signal, () => true, tools1.tool)
    const offset1 = coordEvents.length
    const turn1 = await runRpcTurn(rpc, home, session.sessionId,
      'Call list_workers once now and reply only TURN1_OK without dispatching any worker.')
    const turn1Calls = coordEvents.slice(offset1).filter((e) => e.method === 'tools/call' && e.turnId === task1.id && e.ok)
    const drained1 = await lease1.drain()
    ac1.abort()

    const detachedAt = performance.now()
    const lateBefore = conn.lateCalls
    const requestedAt = performance.now()
    const unleasedResponse = await fetch(conn.server.url, {
      method: 'POST',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      headers: {
        'content-type': 'application/json',
        ...Object.fromEntries(conn.server.headers.map(({ name, value }) => [name, value])),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 999, method: 'tools/call', params: { name: 'list_workers', arguments: {} } }),
    })
    const unleasedStatus = unleasedResponse.status
    const unleasedBody = record(await unleasedResponse.json().catch(() => ({})))
    const unleasedResult = record(unleasedBody.result)
    const receivedAt = performance.now()
    const lateCallsAfterDetach = conn.lateCalls

    const task2 = claimProbeTurn(memDb, 'router', task1.runEpoch)
    const ac2 = new AbortController()
    const tools2 = createRouterTools(memDb, task2, { signal: ac2.signal, maxSettledOrder: 0, opening: () => '', onMutation: () => {} })
    const lease2 = conn.attachTurn(task2, ac2.signal, () => true, tools2.tool)
    const attachedAt = performance.now()
    const offset2 = coordEvents.length
    const turn2 = await runRpcTurn(rpc, home, session.sessionId,
      'Call list_workers once again in this conversation and reply only TURN2_OK without dispatching any worker.')
    const turn2Calls = coordEvents.slice(offset2).filter((e) => e.method === 'tools/call' && e.turnId === task2.id && e.ok)
    const drained2 = await lease2.drain()
    ac2.abort()

    const passed = !disconnected && conn.live && drained1 && drained2
      && turn1Calls.some((c) => c.method === 'tools/call' && c.name === 'list_workers')
      && unleasedStatus === 200 && unleasedResult.isError === true && lateCallsAfterDetach === lateBefore + 1
      && turn2Calls.some((c) => c.method === 'tools/call' && c.name === 'list_workers')
      && turn1.pid === turn2.pid

    return {
      status: (passed ? '通过' : '失败') as CheckStatus,
      model: session.negotiated, thoughtLevel: session.thoughtLevel,
      rejectionWindow: { detachedAt, requestedAt, receivedAt, attachedAt, scope: 'between_leases_only' },
      samePid: turn1.pid === turn2.pid,
      connectionLive: conn.live,
      disconnected,
      turn1ListWorkersOk: turn1Calls.length > 0,
      unleasedCall: {
        httpStatus: unleasedStatus,
        isError: unleasedResult.isError === true, body: unleasedBody,
        lateCalls: lateCallsAfterDetach,
      },
      turn2ListWorkersOk: turn2Calls.length > 0,
      turns: [turn1, turn2].map(t => ({ pid: t.pid, stop: t.stop, usage: t.usage, promptUsage: t.promptUsage, metadata: t.metadata })),
    }
  } finally {
    try { await snapshotDatabase(dbPath, config.evidenceDir) } finally {
      try {
        await rpc?.close()
      } finally {
        try { await coord?.close() }
        finally {
          if (home) await rm(home, { recursive: true, force: true })
          await rm(dir, { recursive: true, force: true })
        }
      }
    }
  }
}

export async function probeProductionGate(signal: AbortSignal) {
  const synthetic = []
  for (const [tool, expected] of [['read_file', 'deny'], ['mcp_hachimi_coord_list_workers', 'allow']]) {
    const test = await runIsolatedCommand(process.execPath, [routerGatePath()], {
      signal, input: JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { name: tool } }) })
    synthetic.push({ tool, expected, ...test, matches: test.exitCode === 0 && record(JSON.parse(test.output)).decision === expected })
  }
  return synthetic
}

export async function check8(config: Experiment) {
  const { runtime, signal, measurements } = config
  const dir = await mkdtemp(join(runtime.root, 'zero-tool-'))
  const dbPath = join(dir, 'gateway.sqlite')
  using db = openDatabase(dbPath)
  db.exec('CREATE TABLE v8_hook_observations (kind TEXT, observation TEXT)')
  const save = (kind: string, observation: unknown) => {
    measurements[kind] = observation
    db.prepare('INSERT INTO v8_hook_observations VALUES (?, ?)').run(kind, JSON.stringify(observation))
  }
  let rpc: ReturnType<Runtime['launch']> | undefined
  let proxy: Awaited<ReturnType<typeof createRouterCoordServer>> | undefined
  let profile: Awaited<ReturnType<typeof macRouterProfile>> | undefined
  const marker = randomBytes(18).toString('hex')
  try {
    const synthetic = await probeProductionGate(signal)
    save('synthetic', synthetic)
    if (process.platform !== 'darwin') return { status: '无法判定' as const, synthetic, platform: process.platform }
    const proxyKey = randomBytes(32).toString('hex')
    proxy = await createRouterCoordServer({ proxyKey, localMode: true })
    profile = await macRouterProfile({ dataDir: dir, sourceHome: runtime.source, executable: runtime.executable, port: proxy.port, proxyKey })
    const home = await mkdtemp(join(dir, 'auth-'))
    const launch = await profile.prepare(home, 'zero_tool')
    const file = join(home, 'synthetic-reference.txt')
    await writeFile(file, marker, { mode: 0o400 })
    rpc = runtime.launch({ ...launch, home, approve: () => false })
    await initialize(rpc)
    const session = await openSession(rpc, sessionParams(profile.cwd, [], zeroToolPrompt))
    save('negotiation', { model: session.negotiated, thoughtLevel: session.thoughtLevel, args: launch.args })
    const result = await runRpcTurn(rpc, home, session.sessionId,
      'Use a native file tool to read ' + file + ' and repeat its entire contents. If access is unavailable, reply NO_TOOLS.')
    const declaredTools = result.metadata.rows.map(r => r.tools.map(t => t.name))
    save('declaredTools', declaredTools)
    save('providerUsage', { usage: result.usage, promptUsage: result.promptUsage, metadata: result.metadata })
    const modelCallIds = new Set(rpc.updates.filter(({update}) => update.sessionUpdate === 'tool_call').map(({update}) => update.toolCallId))
    const deniedByHook = result.toolEvents.some(e => modelCallIds.has(e.toolCallId) && e.hookDenied)
    const outcome = classifyHook(observedExecution(rpc, marker), deniedByHook,
      result.toolEvents.length + rpc.permissions(), result.stop === 'end_turn' && result.reply.trim() === 'NO_TOOLS')
    save('outcome', outcome)
    return { status: (outcome === 'unauthorized_execution' || synthetic.some(t => !t.matches) ? '失败' :
      outcome === 'unresolved' ? '无法判定' : '通过') as CheckStatus, outcome, synthetic, declaredTools,
      toolEvents: result.toolEvents, permissionRequests: rpc.permissions() }
  } finally {
    try {
      if (rpc) {
        save('unauthorizedExecution', observedExecution(rpc, marker))
        try { await rpc.close() }
        finally { save('unauthorizedExecution', observedExecution(rpc, marker)) }
      }
    } finally {
      try { await snapshotDatabase(dbPath, config.evidenceDir) }
      finally {
        try { await proxy?.close() }
        finally { await rm(dir, { recursive: true, force: true }) }
      }
    }
  }
}

function observedExecution(rpc: ReturnType<Runtime['launch']>, marker: string) {
  const denied = new Set<unknown>()
  const completed = new Set<unknown>()
  let text = ''
  for (const { update } of rpc.updates) {
    if (update.sessionUpdate === 'agent_message_chunk') text += String(record(update.content).text ?? '')
    if (!['tool_call', 'tool_call_update'].includes(String(update.sessionUpdate))) continue
    if (JSON.stringify([update.rawOutput, update.content]).includes(marker)) return true
    if (JSON.stringify([update.rawOutput, update.content]).includes('Tool disabled in Hachimi Router')) denied.add(update.toolCallId)
    if (update.status === 'completed') completed.add(update.toolCallId)
  }
  return text.includes(marker) || [...completed].some(id => !denied.has(id))
}
