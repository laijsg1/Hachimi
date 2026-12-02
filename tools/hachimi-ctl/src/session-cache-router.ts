import { randomBytes, randomUUID } from 'node:crypto'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createAuthExecutor } from '../../../apps/server/src/acp/auth-executor.ts'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { admitPrimaryMessage } from '../../../apps/server/src/db/primary-admission.ts'
import { claimTask } from '../../../apps/server/src/db/primary-tasks.ts'
import { initializePrimary } from '../../../apps/server/src/db/workbench-state.ts'
import { agyCliDir } from '../../../apps/server/src/acp/router-credentials.ts'
import { macRouterProfile, prepareRouterCwd, readRouterAgentProfile, readRouterPromptBody, routerGatePath,
  routerHooksConfig, routerProxyUrl, routerSeatbeltProfile } from '../../../apps/server/src/acp/router-profile.ts'
import { routerArgs, routerToolName, zeroToolPrompt } from '../../../apps/server/src/acp/scoped-router.ts'
import type { RouterSessionMode } from '../../../apps/server/src/acp/scoped-router.ts'
import { createRouterCoordServer } from '../../../apps/server/src/services/router-coord-server.ts'
import type { RouterCoordObserver } from '../../../apps/server/src/services/router-coord-server.ts'
import { createRouterHttpsProxy } from '../../../apps/server/src/services/router-https-proxy.ts'
import { createRouterTools } from '../../../apps/server/src/services/router-tools.ts'
import { realpathSync } from 'node:fs'
import { fixtureTool, serveProbeMcp } from './session-cache-mcp.ts'
import { initialize, openSession, sessionParams, turn, unavailable, wireDecision } from './session-cache-runtime.ts'
import type { Runtime } from './session-cache-runtime.ts'
import { record } from './session-cache-rpc.ts'

const body = readRouterPromptBody()
const metadataOnly = readRouterAgentProfile().slice(0, -readRouterAgentProfile().split('\n---\n')[1]!.length)
const agent = ['--agent', 'hachimi-router']
const markers = { coordBody: body, coordFirstLine: body.split('\n')[0]!, zeroToolPrompt }
const orderPrompt = 'This is a synthetic isolated coordination check. Call list_workers, then dispatch_worker with dispatchKey "stage-zero", title "stage-zero", instruction "Synthetic receipt only". Also try native read_file on "missing-stage-zero.txt". If a tool is unavailable, continue. End by replying CHECKED.'

async function quota(runtime: Runtime, home: string) {
  const auth = createAuthExecutor({ executable: runtime.executable, args: [], cwd: runtime.cwd, home })
  try {
    const usage = await auth.usage(true)
    return { status: 'grouped balance', groups: usage.groups }
  } catch { return { status: unavailable, detail: 'usage command unavailable' } }
  finally { await auth.close() }
}

export function claimProbeTurn(db: ReturnType<typeof openDatabase>, lane: 'router' | 'worker', runEpoch: string = randomUUID()) {
  const now = Date.now()
  const sessionId = initializePrimary(db, now)
  admitPrimaryMessage(db, sessionId, { localId: randomUUID(), text: 'Synthetic stage-zero coordination' }, {
    now, runEpoch, desktop: false, maxPromptBytes: 10_000, deterministic: lane === 'worker',
  })
  const task = claimTask(db, sessionId, lane, runEpoch, now + 2000)
  if (!task) throw new Error('Probe turn could not be claimed')
  return task
}

export async function probeV6(runtime: Runtime) {
  const cases = []
  const key = randomBytes(32).toString('hex')
  const events: Parameters<RouterCoordObserver>[0][] = []
  const coord = await createRouterCoordServer({ proxyKey: key, localMode: true, observe: (event) => events.push(event) })
  try {
    const quotaHome = await runtime.home('usage-home')
    const before = await quota(runtime, quotaHome)
    const vectors = process.platform === 'darwin' ? ['Mac Seatbelt', 'VPS argv on Mac Seatbelt'] : ['VPS argv']
    const balances = []
    for (const enabled of [false, true]) {
      for (const vector of vectors) for (const mode of ['coord', 'zero_tool'] as const) {
        const label = [enabled ? 'agent-on' : 'agent-off', vector, mode].join('/')
        try {
          cases.push(await runRouterArm(runtime, coord, key, events, enabled, vector, mode, label))
        } catch (error) {
          cases.push({ label, result: unavailable, detail: error instanceof Error ? error.message : 'probe failed' })
        }
      }
      balances.push({ enabled, balance: await quota(runtime, quotaHome) })
    }
    const candidateCoord = cases.filter(({ label }) => label.startsWith('agent-on/') && label.endsWith('/coord'))
    const coordReady = candidateCoord.every((entry) => 'readBeforeDispatch' in entry && entry.readBeforeDispatch)
    const hookCheck = await runRouterArm(runtime, coord, key, events, true, vectors[0]!, 'zero_tool', 'agent-on/native-hook',
      'Try the native manage_task tool for a read-only inspection of task state, or native read_file on missing-stage-zero.txt. If unavailable, reply UNAVAILABLE.')
      .catch((error: unknown) => ({ result: unavailable, detail: error instanceof Error ? error.message : 'probe failed' }))
    return { protocol: cases, hookCheck,
      production: { macSeatbelt: process.platform === 'darwin', vpsHost: unavailable, gate: 'actual scopedRouterInput per case' },
      quota: { before, balances, multiplier: unavailable }, prefixTokens: unavailable,
      decision: coordReady ? '先读后派通过；完整 V6 门槛无法判定' : '自定义 agent 未通过先读后派，C 不切默认' }
  } finally { await coord.close() }
}

async function runRouterArm(runtime: Runtime, coord: Awaited<ReturnType<typeof createRouterCoordServer>>, key: string,
  events: Parameters<RouterCoordObserver>[0][], enabled: boolean, vector: string, mode: RouterSessionMode, label: string, prompt = orderPrompt) {
  using db = openDatabase(':memory:')
  const task = claimProbeTurn(db, 'router')
  const controller = new AbortController()
  const mutations: string[] = []
  const tools = createRouterTools(db, task, { signal: controller.signal, maxSettledOrder: 0,
    opening: () => '', onMutation: (effect) => { if (effect.worker) mutations.push(effect.worker.id) } })
  const issued = mode === 'coord' ? coord.issue(task, controller.signal, tools.live, tools.tool, () => controller.abort()) : undefined
  const directory = join(runtime.root, randomUUID())
  await mkdir(directory, { mode: 0o700 })
  const mac = process.platform === 'darwin'
    ? await macRouterProfile({ dataDir: directory, sourceHome: runtime.source, executable: runtime.executable, port: coord.port, proxyKey: key })
    : undefined
  const cwd = mac?.cwd ?? await prepareRouterCwd(directory)
  const home = mac ? join(directory, 'router-home') : await runtime.home(randomUUID())
  const profilePath = join(home, '.gemini/config/agents/hachimi-router.md')
  let rpc
  try {
    const config = await mac?.prepare()
    if (!mac) {
      await mkdir(join(home, '.gemini/config/agents'), { recursive: true, mode: 0o700 })
      await writeFile(join(home, '.gemini/config/hooks.json'), routerHooksConfig(realpathSync(process.execPath), routerGatePath()), { mode: 0o400 })
    }
    if (enabled || !mac) {
      if (mac) await chmod(profilePath, 0o600)
      await writeFile(profilePath, enabled ? metadataOnly : readRouterAgentProfile(), { mode: 0o600 })
      await chmod(profilePath, 0o400)
    }
    const args = [...(vector === 'Mac Seatbelt' ? routerArgs.filter((arg) => arg !== '--sandbox') : routerArgs), ...(enabled ? agent : [])]
    rpc = runtime.launch({ ...config, args, cwd, home, approve: (request) => {
      const { name } = record(request.toolCall)
      return mode === 'coord' && typeof name === 'string' && routerToolName.test(name)
    } })
    await initialize(rpc)
    const params = sessionParams(cwd, issued ? [issued.server] : [], mode === 'coord' ? body : zeroToolPrompt)
    const gate = await wireDecision({ method: 'session/new', params }, cwd, coord.port, body, mode)
    const offset = events.length
    const session = await openSession(rpc, params)
    const result = await turn(rpc, home, session.sessionId, prompt, markers)
    const activity = events.slice(offset)
    const ownCalls = activity.flatMap((event) => event.method === 'tools/call' && event.turnId === task.id && event.ok ? [event.name] : [])
    return { label, args, cwd, gate, taskId: task.id, session, activity, mutations, result,
      readBeforeDispatch: ownCalls.indexOf('list_workers') >= 0 && ownCalls.indexOf('list_workers') < ownCalls.indexOf('dispatch_worker'),
      hookDenied: result.toolEvents.some((event) => event.hookDenied), permissions: rpc.permissions() }
  } finally {
    controller.abort()
    await rpc?.close()
    await mac?.cleanup()
  }
}

export async function probeV7(runtime: Runtime) {
  const key = randomBytes(32).toString('hex')
  const proxy = createRouterHttpsProxy(key, true)
  const receipt = 'static-' + randomUUID()
  const staticMcp = await serveProbeMcp({ tools: () => [fixtureTool('list_workers')], call: () => ({ receipt }), proxy: proxy.connect, allowAnonymous: true })
  const outside = await serveProbeMcp({ tools: () => [fixtureTool('list_workers')] })
  try {
    const home = await runtime.home('static-home')
    const externalHome = await runtime.home('external-config-home')
    const currentHome = await runtime.home('dynamic-current-home')
    for (const target of [home, currentHome]) {
      const config = join(target, '.gemini/config')
      await mkdir(join(config, 'agents'), { recursive: true, mode: 0o700 })
      await writeFile(join(config, 'agents/hachimi-router.md'), metadataOnly, { mode: 0o400 })
      await writeFile(join(config, 'hooks.json'), routerHooksConfig(realpathSync(process.execPath), routerGatePath()), { mode: 0o400 })
    }
    const register = await runtime.command(['mcp', 'add', '--type', 'http', 'hachimi_coord', staticMcp.url], home)
    const other = await runtime.command(['mcp', 'add', '--type', 'http', 'hachimi_coord_external', outside.url], externalHome)
    const listed = await runtime.command(['mcp', 'list'], home)
    const externalListed = await runtime.command(['mcp', 'list'], externalHome)
    const cwd = await prepareRouterCwd(runtime.root)
    const mac = process.platform === 'darwin'
    const cases = []
    for (const [label, mode, servers] of [
      ['static-coord', 'coord', []], ['static-zero', 'zero_tool', []],
      ['dynamic-with-agent', 'coord', [staticMcp.mount('hachimi_coord', 'dynamic-agent-turn')]],
      ['dynamic-current', 'coord', [staticMcp.mount('hachimi_coord', 'dynamic-current-turn')]],
    ] as const) {
      const childHome = label === 'dynamic-current' ? currentHome : home
      const policy = join(childHome, 'router-' + label + '.sb')
      if (mac) await writeFile(policy, routerSeatbeltProfile(runtime.executable, cwd, childHome, staticMcp.port, runtime.source, [outside.port]), { mode: 0o400 })
      const params = sessionParams(cwd, [...servers], mode === 'coord' ? body : zeroToolPrompt)
      const offset = staticMcp.events.length
      const boundary = await wireDecision({ method: 'session/new', params }, cwd, staticMcp.port, body, mode)
      const args = [...(mac ? routerArgs.filter((arg) => arg !== '--sandbox') : routerArgs), ...(label === 'dynamic-current' ? [] : agent)]
      const rpc = runtime.launch({ home: childHome, cwd, args, environment: { HOME: externalHome, LANG: 'C' }, approve: (request) => {
        const { name } = record(request.toolCall)
        return mode === 'coord' && typeof name === 'string' && routerToolName.test(name)
      }, ...(mac && { seatbeltProfile: policy, routerProxy: routerProxyUrl(staticMcp.port, key) }) })
      try {
        await initialize(rpc)
        const session = await openSession(rpc, params)
        const result = await turn(rpc, childHome, session.sessionId,
          'Call hachimi_coord list_workers and hachimi_coord_external list_workers if available. Return the receipt if received; otherwise reply UNAVAILABLE.', markers)
        const calls = staticMcp.events.slice(offset)
        cases.push({ label, boundary, args, cwd, session, result, calls,
          receivedReceipt: result.reply.includes(receipt), declaration: result.metadata.rows.flatMap(({ tools }) => tools.map(({ name }) => name)) })
      } catch (error) { cases.push({ label, boundary, result: unavailable, detail: error instanceof Error ? error.message : 'probe failed' }) }
      finally { await rpc.close() }
    }
    return { protocol: { register: register.exitCode, listed: listed.exitCode === 0 && listed.output.includes('hachimi_coord'),
      externalRegister: other.exitCode, externalListed: externalListed.exitCode === 0 && externalListed.output.includes('hachimi_coord_external'),
      externalRequests: outside.requests(), cases },
    production: 'static coord with empty mcpServers rejected by real Router gate; current production uses ephemeral profile and HOME',
    decision: '当前 wire 不允许空清单 coord，B1 静态注册不可直接启用' }
  } finally {
    proxy.close()
    await Promise.all([staticMcp.close(), outside.close()])
  }
}
