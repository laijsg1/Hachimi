import { randomBytes, randomUUID } from 'node:crypto'
import { copyFile, mkdir, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { prepareRouterCwd, macRouterProfile } from '../../../apps/server/src/acp/router-profile.ts'
import { createRouterCoordServer } from '../../../apps/server/src/services/router-coord-server.ts'
import { messageText, ProbeRpcError, record } from './session-cache-rpc.ts'
import { fixtureTool, serveProbeMcp } from './session-cache-mcp.ts'
import { confirmModel, initialize, openSession, promptRequest, sessionFile, sessionParams, turn, unavailable, wireDecision, workerRestoreDecision } from './session-cache-runtime.ts'
import type { Rpc, Runtime } from './session-cache-runtime.ts'

function outcome(error: unknown) {
  return error instanceof ProbeRpcError ? { rpcCode: error.code } : { result: unavailable, detail: error instanceof Error ? error.message : 'unknown' }
}

function seedText(marker: string) {
  const padding = Array.from({ length: 100 }, () => randomBytes(32).toString('hex')).join('\n')
  return 'Remember this exact receipt for a later turn: ' + marker + '. Reply only READY. Ignore synthetic padding below.\n' + padding
}
const recall = 'Return only the exact receipt you were asked to remember earlier in this conversation.'

export async function probeV1(runtime: Runtime) {
  const methods = ['session/load', 'session/resume']
  const home = await runtime.home('retained-home')
  const cwd = runtime.cwd
  const rpc = runtime.launch({ home })
  const initial = record((await initialize(rpc)).agentCapabilities)
  const branches = []
  for (const method of methods) {
    const marker = 'receipt-' + randomUUID()
    const session = await openSession(rpc, sessionParams(cwd))
    branches.push({ method, marker, session, seed: await turn(rpc, home, session.sessionId, seedText(marker), { marker }) })
  }
  const exit = await rpc.close()
  const routerCwd = await prepareRouterCwd(runtime.root)
  const production = []
  const restored = []
  for (const { method, marker, session, seed } of branches) {
    const params = { ...sessionParams(cwd), sessionId: session.sessionId }
    const retainedDb = (await stat(sessionFile(home, session.sessionId)).catch(() => undefined))?.isFile() ?? false
    const replacement = runtime.launch({ home })
    const caps = record((await initialize(replacement)).agentCapabilities)
    const advertised = method === 'session/load' ? caps.loadSession === true : 'resume' in record(caps.sessionCapabilities)
    let observation
    let wrongId
    let wrongHome
    try {
      if (advertised) {
        const cursor = replacement.updates.length
        const restoredSession = await replacement.request(method, params)
        const replay = replacement.updates.slice(cursor).filter(({ sessionId }) => sessionId === session.sessionId).map(({ update }) => update)
        const replayedUser = messageText(replay, 'user_message_chunk').includes(marker)
        const replayedAgent = messageText(replay).includes('READY')
        const model = await confirmModel(replacement, session.sessionId, restoredSession)
        const next = await turn(replacement, home, session.sessionId, recall, { marker })
        observation = {
          model, replayedUser, replayedAgent, replayUpdates: replay.map(({ sessionUpdate }) => sessionUpdate),
          context: next.reply.trim() === marker, next,
        }
        wrongId = await replacement.request(method, { ...params, sessionId: randomUUID() }).then(() => 'accepted', outcome)
        const isolated = runtime.launch({ home: await runtime.home(method.slice(8) + '-different-home') })
        try {
          await initialize(isolated)
          wrongHome = await isolated.request(method, params).then(() => 'accepted', outcome)
        } finally { await isolated.close() }
      }
    } catch (error) { observation = outcome(error) }
    finally { await replacement.close() }
    restored.push({ method, marker, cwd, session, seed, retainedDb, replacementPid: replacement.pid, advertised, observation,
      wrongId: wrongId ?? unavailable, wrongHome: wrongHome ?? unavailable })
    production.push({ method, router: await wireDecision({ method, params }, routerCwd, 0), projectWorker: await workerRestoreDecision(cwd, method) })
  }
  let macCleanup: unknown = unavailable
  if (process.platform === 'darwin') {
    const proxy = await createRouterCoordServer()
    try {
      const profile = await macRouterProfile({ dataDir: runtime.root, sourceHome: runtime.source,
        executable: runtime.executable, port: proxy.port, proxyKey: 'stage-zero' })
      const config = await profile.prepare()
      const probe = sessionFile(config.home!, branches[0]!.session.sessionId)
      await mkdir(dirname(probe), { recursive: true })
      await copyFile(sessionFile(home, branches[0]!.session.sessionId), probe)
      const before = (await stat(probe)).isFile()
      await profile.cleanup()
      macCleanup = { before, after: await stat(probe).then(() => true, () => false) }
    } catch (error) { macCleanup = outcome(error) }
    finally { await proxy.close() }
  }
  return { protocol: { initial, originalExit: exit, restored }, production: { wire: production, macCleanup, vpsLifecycle: 'source review: per-connection HOME removed' },
    decision: Object.fromEntries(restored.map(({ method, observation }) => [method,
      observation && 'context' in observation && observation.context
        && (method === 'session/load' ? observation.replayedUser && observation.replayedAgent : !observation.replayedUser && !observation.replayedAgent)
        ? '上下文恢复成功' : unavailable])) }
}

async function until(check: () => boolean, timeout: number) {
  const deadline = performance.now() + timeout
  while (!check() && performance.now() < deadline) await delay(20)
  return check()
}

export async function probeV2(runtime: Runtime) {
  const reached = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const release = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  let calls = 0
  const mcp = await serveProbeMcp({
    tools: () => [fixtureTool('wait_for_receipt', 'Wait for the test harness to release a synthetic read.')],
    async call() {
      const index = calls++
      reached[index]?.resolve()
      await release[index]?.promise
      return 'released'
    },
  })
  const home = await runtime.home('cancel-home')
  const rpc = runtime.launch({ home, approve: (request) => JSON.stringify(record(request.toolCall)).includes('wait_for_receipt') })
  const waitForTool = 'Call MCP tool wait_for_receipt now and then reply FINAL. Do not use any other tool.'
  try {
    await initialize(rpc)
    const mounted = mcp.mount('stage_zero')
    const { sessionId } = await openSession(rpc, sessionParams(runtime.cwd, [mounted]))
    const marker = 'receipt-' + randomUUID()
    const seed = await turn(rpc, home, sessionId, seedText(marker), { marker })
    const pending = promptRequest(rpc, sessionId, waitForTool)
    void pending.catch(() => undefined)
    const gate = await Promise.race([reached[0]!.promise.then(() => true), pending.then(() => false, () => false), delay(15_000, false, { ref: false })])
    let normal: unknown = { gate, result: unavailable }
    if (gate) {
      const beforeCancel = rpc.updates.length
      rpc.notify('session/cancel', { sessionId })
      const cancelled = await Promise.race([pending, delay(5000, { stopReason: 'pending' }, { ref: false })]).catch(outcome)
      const afterResponse = rpc.updates.length
      release[0]!.resolve()
      await delay(300)
      const late = rpc.updates.slice(afterResponse).filter((event) => event.sessionId === sessionId)
      const next = 'stopReason' in cancelled && cancelled.stopReason === 'cancelled'
        ? await turn(rpc, home, sessionId, recall, { marker }) : undefined
      normal = { gate, cancelled, updatesBeforeCancel: beforeCancel, updatesAtReply: afterResponse,
        lateUpdates: late.map(({ update }) => update.sessionUpdate), next, context: next?.reply.trim() === marker }
    }
    const race = await openSession(rpc, sessionParams(runtime.cwd))
    const completed = promptRequest(rpc, race.sessionId, 'Reply only DONE.')
    void completed.catch(() => undefined)
    const cursor = rpc.updates.length
    const finalChunk = await until(() => messageText(rpc.updates.slice(cursor)
      .filter((event) => event.sessionId === race.sessionId).map(({ update }) => update)).includes('DONE'), 15_000)
    if (finalChunk) rpc.notify('session/cancel', { sessionId: race.sessionId })
    const raceResult = await completed.catch(outcome)
    // Exercise a withheld MCP response with its own session. No prompt is replayed if the cancel never resolves.
    const stuck = await openSession(rpc, sessionParams(runtime.cwd, [mounted]))
    const second = promptRequest(rpc, stuck.sessionId, waitForTool)
    void second.catch(() => undefined)
    const stuckGate = await until(() => calls > (gate ? 1 : 0), 12_000)
    let withheld: unknown = { gate: stuckGate, result: unavailable }
    if (stuckGate) {
      rpc.notify('session/cancel', { sessionId: stuck.sessionId })
      const result = await Promise.race([second, delay(3000, { stopReason: 'pending' }, { ref: false })]).catch(outcome)
      if ('stopReason' in result && result.stopReason === 'pending') {
        withheld = { ...stuck, result, action: 'process stopped without continuing', exit: await rpc.kill() }
        return { protocol: { seed, normal, withheld, race: { ...race, finalChunk, result: raceResult }, mcp: mcp.events }, production: 'stuck cancel quarantines process; continuation requires drained execution', decision: normal }
      }
      withheld = { ...stuck, result }
    }
    release[1]!.resolve()
    return { protocol: { seed, normal, withheld, race: { ...race, finalChunk, result: raceResult }, mcp: mcp.events },
      production: 'stuck cancel quarantines process; no production same-session steer', decision: normal }
  } finally {
    for (const gate of release) gate.resolve()
    await rpc.close()
    await mcp.close()
  }
}
