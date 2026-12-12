import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { appendFile, chmod, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { pairingCreateResponseSchema, primaryBootstrapSchema, taskPanelResponseSchema } from '@hachimi/protocol'
import { createIsolation, runIsolatedCommand, startIsolatedServer } from './isolated-process.ts'
import { startRealLocalGateway } from './real-local-fixture.ts'

export type FuzzScenarioProfile = 'normal' | 'approval' | 'slow-gate' | 'report' | 'subtask'

export type SandboxState = {
  runId: string
  mode: 'fake-agy' | 'real-agy'
  pid: number
  startedAtMs: number
  gatewayUrl: string
  authToken: string
  opsPort: number | null
  opsToken: string | null
  proxyPort: number
  proxyOrigin: string
  distDir: string
  repoDir?: string
  scenarioPath: string | null
  gateDir: string | null
  gatewayLogPath: string
  wireLogPath: string | null
  lastGateName: string | null
  lastLogOffset: number
}

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const webDistSource = join(repoRoot, 'apps/web/dist')
const webSrcSource = join(repoRoot, 'apps/web/src')
const sandboxBaseDir = join(tmpdir(), 'hachimi-ui-fuzz')
const latestPointerPath = join(sandboxBaseDir, 'latest.json')
const bootstrapQuery = 'limit=50&taskLimit=20&taskThreads=1&taskThreadsV2=1&taskThreadsV3=1&taskThreadsV4=1&taskThreadsV5=1&taskThreadsV6=1'

export async function allocateFreePort(): Promise<number> {
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const address = listener.address()
  const closed = once(listener, 'close')
  listener.close()
  await closed
  if (!address || typeof address === 'string') throw new Error('Unable to allocate loopback port')
  return address.port
}

async function latestMtimeMs(dir: string): Promise<number> {
  let newest = 0
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      const sub = await latestMtimeMs(full)
      if (sub > newest) newest = sub
    } else if (entry.isFile()) {
      const info = await stat(full)
      if (info.mtimeMs > newest) newest = info.mtimeMs
    }
  }
  return newest
}

export async function isDistFresh(distDir: string, srcDir: string): Promise<boolean> {
  try {
    const indexStat = await stat(join(distDir, 'index.html'))
    const srcMtime = await latestMtimeMs(srcDir)
    return indexStat.mtimeMs >= srcMtime
  } catch {
    return false
  }
}

export function buildFuzzScenario(profile: FuzzScenarioProfile, gateName?: string) {
  const suffix = gateName || `fuzz-gate-${randomBytes(4).toString('hex')}`
  const commonVariants: Record<string, unknown>[] = [
    {
      channel: 'intent',
      steps: [{ type: 'intent_reply', intent: 'none' }],
    },
    {
      channel: 'thread_title',
      steps: [
        {
          type: 'update',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '{"title":"探索子任务","statusLabel":null}' },
          },
        },
      ],
    },
    {
      channel: 'memory_triage',
      steps: [
        {
          type: 'update',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '{"shouldExtract":false,"reason":"fuzz_sandbox"}' },
          },
        },
      ],
    },
  ]

  const defaultWorkerSteps = [
    { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正在处理你的请求，' } } },
    { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '这里是隔离沙盒 Worker 的流式输出回复。' } } },
  ]

  let routerSteps: Record<string, unknown>[]
  let workerSteps: Record<string, unknown>[] = defaultWorkerSteps

  if (profile === 'approval') {
    routerSteps = [
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好的，我派发后台任务来执行这项操作，执行前会请你确认。' } } },
      {
        type: 'coord_call',
        name: 'dispatch_worker',
        callId: `fuzz-approval-${randomBytes(3).toString('hex')}`,
        input: { dispatchKey: '$unique', title: '外部写入确认任务', instruction: '向目标系统提交变更并在执行前请求审批', complexityScore: 0.7 },
      },
    ]
    workerSteps = [
      {
        type: 'permission',
        toolCall: { toolCallId: `fuzz-perm-${randomBytes(3).toString('hex')}`, kind: 'execute', title: '提交模拟外部变更' },
        options: [
          { name: 'Allow once', kind: 'allow_once', optionId: 'fuzz-allow-once' },
          { name: 'Allow always', kind: 'allow_always', optionId: 'fuzz-allow-always' },
          { name: 'Reject once', kind: 'reject_once', optionId: 'fuzz-reject-once' },
        ],
        rejectedText: '已按你的决定取消该外部操作，未产生任何副作用。',
      },
      { type: 'effect', name: 'fuzz-approved-write' },
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已获得批准，模拟外部写入已完成。' } } },
    ]
  } else if (profile === 'slow-gate') {
    routerSteps = [
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到，已启动慢速后台任务（挂起在闸门等待放行或停止/插话）。' } } },
      {
        type: 'coord_call',
        name: 'dispatch_worker',
        callId: `fuzz-slow-${randomBytes(3).toString('hex')}`,
        input: { dispatchKey: '$unique', title: '长耗时流式任务', instruction: '分阶段输出并等待闸门放行', complexityScore: 0.8 },
      },
    ]
    workerSteps = [
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一阶段预览已输出，正在等待外部闸门放行……' } } },
      { type: 'gate', name: suffix },
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n\n闸门已放行，后台任务顺利完成。' } } },
    ]
  } else if (profile === 'report') {
    routerSteps = [
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正在为你整理并生成可下载的 Markdown 报告。' } } },
      {
        type: 'coord_call',
        name: 'dispatch_worker',
        callId: `fuzz-report-${randomBytes(3).toString('hex')}`,
        input: { dispatchKey: '$unique', title: '生成探索报告', instruction: '产出可下载报告文件', complexityScore: 0.7 },
      },
    ]
    workerSteps = [
      { type: 'report', name: 'fuzz-report.md', label: '下载探索报告', content: '# 隔离沙盒探索报告\n\n- 状态：正常\n- 来源：ui-fuzz-sandbox\n' },
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '报告已生成，点击上方链接可验证鉴权下载。' } } },
    ]
  } else if (profile === 'subtask') {
    routerSteps = [
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已在主会话收到，你可以切换至子会话继续分步流式探索。' } } },
    ]
    workerSteps = [
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '【子会话流式块 1】已读取上下文，准备分析……\n' } } },
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '【子会话流式块 2】分析完毕，可以进行 `/compact` 或继续追问。' } } },
    ]
  } else {
    routerSteps = [
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好！这是隔离沙盒 Router 的第一段流式预览，' } } },
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '紧接着是第二段正式回复，方便你在界面验证 Markdown、换行与预览收口。' } } },
    ]
  }

  return {
    gateName: profile === 'slow-gate' ? suffix : null,
    scenario: {
      usage: true,
      steps: workerSteps,
      variants: [
        ...commonVariants,
        { channel: 'router', steps: routerSteps },
        { channel: 'worker', steps: workerSteps },
      ],
    },
  }
}

export async function writeScenarioAtomically(scenarioPath: string, scenario: object): Promise<void> {
  const tempPath = `${scenarioPath}.tmp.${randomBytes(6).toString('hex')}`
  await writeFile(tempPath, JSON.stringify(scenario, null, 2), { mode: 0o600 })
  await rename(tempPath, scenarioPath)
}

export async function issueOpsPairing(opsPort: number, opsToken: string, proxyOrigin: string, label: string, role: 'owner' | 'device') {
  const res = await fetch(`http://127.0.0.1:${opsPort}/api/pairing/create`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + opsToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ label, role, url: proxyOrigin }),
    signal: AbortSignal.timeout(5000),
  })
  if (res.status !== 201) {
    throw new Error(`Ops pairing creation failed (${res.status}): ${await res.text()}`)
  }
  return pairingCreateResponseSchema.parse(await res.json())
}

export async function issueLocalPairing(gatewayUrl: string, authToken: string, proxyOrigin: string, label: string, role: 'owner' | 'device') {
  const res = await fetch(`${gatewayUrl}/api/pairing/create`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + authToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ label, role, url: proxyOrigin }),
    signal: AbortSignal.timeout(5000),
  })
  if (res.status !== 201 && res.status !== 200) {
    throw new Error(`Local pairing creation failed (${res.status}): ${await res.text()}`)
  }
  return pairingCreateResponseSchema.parse(await res.json())
}

async function saveSandboxState(statePath: string, state: SandboxState): Promise<void> {
  const tmp = `${statePath}.tmp.${randomBytes(4).toString('hex')}`
  await writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 })
  await rename(tmp, statePath)
  await chmod(statePath, 0o600).catch(() => {})
}

async function loadSandboxState(runId?: string): Promise<{ statePath: string; state: SandboxState }> {
  let statePath: string
  if (runId) {
    statePath = join(sandboxBaseDir, runId, 'state.json')
  } else {
    const pointer = JSON.parse(await readFile(latestPointerPath, 'utf8')) as { statePath: string }
    statePath = pointer.statePath
  }
  const state = JSON.parse(await readFile(statePath, 'utf8')) as SandboxState
  return { statePath, state }
}

export async function collectXray(state: SandboxState, statePath?: string) {
  const headers = {
    Authorization: 'Bearer ' + state.authToken,
    'Accept-Language': '*',
  }
  const [bootRes, tasksRes] = await Promise.all([
    fetch(`${state.gatewayUrl}/api/primary/bootstrap?${bootstrapQuery}`, { headers, signal: AbortSignal.timeout(5000) }),
    fetch(`${state.gatewayUrl}/api/primary/tasks?view=panel&limit=20&offset=0`, { headers, signal: AbortSignal.timeout(5000) }),
  ])
  if (!bootRes.ok) throw new Error(`Bootstrap xray failed (${bootRes.status})`)
  if (!tasksRes.ok) throw new Error(`Task panel xray failed (${tasksRes.status})`)

  const bootstrap = primaryBootstrapSchema.parse(await bootRes.json())
  const taskPanel = taskPanelResponseSchema.parse(await tasksRes.json())

  let newGatewayLog = ''
  try {
    const fullLog = await readFile(state.gatewayLogPath, 'utf8')
    const offset = Math.min(state.lastLogOffset, fullLog.length)
    newGatewayLog = fullLog.slice(offset)
    if (statePath && fullLog.length !== state.lastLogOffset) {
      await saveSandboxState(statePath, { ...state, lastLogOffset: fullLog.length })
    }
  } catch {
    // Log file may not exist yet.
  }

  let recentWireEvents: string[] = []
  if (state.wireLogPath) {
    try {
      const rawWire = await readFile(state.wireLogPath, 'utf8')
      recentWireEvents = rawWire
        .trim()
        .split('\n')
        .filter(Boolean)
        .slice(-15)
        .map((line) => (line.length > 240 ? line.slice(0, 240) + '…' : line))
    } catch {
      // Wire log may not exist before first ACP turn.
    }
  }

  let modelUsage: unknown = null
  if (state.mode === 'real-agy') {
    try {
      const usageRes = await fetch(
        `${state.gatewayUrl}/api/v2/model-usage?fromMs=${state.startedAtMs}&toMs=${Date.now() + 1000}`,
        { headers, signal: AbortSignal.timeout(5000) },
      )
      if (usageRes.ok) modelUsage = await usageRes.json()
    } catch {
      // Ignore model-usage telemetry errors in xray.
    }
  }

  return {
    runId: state.runId,
    mode: state.mode,
    sessionId: bootstrap.session.id,
    tailMessageCount: bootstrap.tailMessages.length,
    lastSeq: bootstrap.tailMessages.at(-1)?.seq ?? 0,
    activeTasks: taskPanel.tasks.map((t) => ({
      id: t.id,
      generation: t.generation,
      source: t.source,
      executionStatus: t.executionStatus,
      hasPendingApproval: t.hasPendingApproval,
    })),
    pendingPermissions: bootstrap.pendingPermissions.map((p) => ({
      id: p.id,
      turnId: p.turnId,
      status: p.status,
      action: p.action ?? null,
    })),
    receipts: bootstrap.pendingReceipts.map((r) => ({
      id: r.id,
      turnId: r.turnId,
      status: r.status,
    })),
    taskThreads: (bootstrap.taskThreads ?? []).map((th) => ({
      sessionId: th.sessionId,
      status: th.status,
      title: th.title,
    })),
    lastGateName: state.lastGateName,
    gatewayLogDelta: newGatewayLog.slice(-4000),
    recentWireEvents,
    ...(modelUsage !== null ? { modelUsage } : {}),
  }
}

async function runStart(rawArgs: string[]) {
  const { values } = parseArgs({
    args: rawArgs,
    options: {
      'skip-build-check': { type: 'boolean', default: false },
      'real-agy': { type: 'boolean', default: false },
      'run-id': { type: 'string' },
    },
  })

  if (!values['skip-build-check'] && !(await isDistFresh(webDistSource, webSrcSource))) {
    const built = await runIsolatedCommand('pnpm', ['build:web'], { cwd: repoRoot, env: process.env })
    if (built.exitCode !== 0) {
      throw new Error(`pnpm build:web failed (${String(built.exitCode)}): ${(built.errors || built.output).slice(-1000)}`)
    }
  }

  const runId = values['run-id'] || `hachimi-fuzz-${Date.now()}-${randomBytes(3).toString('hex')}`
  const stateDir = join(sandboxBaseDir, runId)
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  const statePath = join(stateDir, 'state.json')

  if (values['real-agy']) {
    const proxyPort = await allocateFreePort()
    const proxyOrigin = `http://127.0.0.1:${proxyPort}`
    const distDir = join(stateDir, 'dist')
    const gatewayLogPath = join(stateDir, 'gateway.log')
    await cp(webDistSource, distDir, { recursive: true })
    const gateway = await startRealLocalGateway(runId, { gatewayLogPath, publicOrigin: proxyOrigin })
    try {
      const pairing = await issueLocalPairing(gateway.url, gateway.authToken, proxyOrigin, 'UI Fuzz Real Owner', 'owner')
      const state: SandboxState = {
        runId,
        mode: 'real-agy',
        pid: process.pid,
        startedAtMs: Date.now(),
        gatewayUrl: gateway.url,
        authToken: gateway.authToken,
        opsPort: null,
        opsToken: null,
        proxyPort,
        proxyOrigin,
        distDir,
        repoDir: gateway.repoDir,
        scenarioPath: null,
        gateDir: null,
        gatewayLogPath,
        wireLogPath: null,
        lastGateName: null,
        lastLogOffset: 0,
      }
      await saveSandboxState(statePath, state)
      await writeFile(latestPointerPath, JSON.stringify({ runId, statePath }, null, 2), { mode: 0o600 })
      await chmod(latestPointerPath, 0o600).catch(() => {})

      const recommendedProxyArgs = [
        `--port ${proxyPort}`,
        `--static-dir ${distDir}`,
        `--target ${gateway.url}`,
        '--api-prefix /api,/health,/ws,/mcp-oauth/callback',
        '--ws-mitm-path /ws',
        `--pass-heartbeat '"type":"ping"','"type":"pong"'`,
      ].join(' ')

      process.stdout.write(JSON.stringify({
        ready: true,
        mode: 'real-agy',
        runId,
        proxyPort,
        proxyOrigin,
        gatewayUrl: gateway.url,
        distDir,
        repoDir: gateway.repoDir,
        pairingCode: pairing.pairing,
        recommendedProxyArgs,
        streamHints: {
          primary: '"type":"reply.preview"',
          subsession: '"type":"turn.stream"',
          permission: '"type":"permission.updated"',
          finalMessage: '"type":"message.created"',
          recommendedHoldTimeoutMs: 90000,
        },
      }) + '\n')

      let stopping = false
      const shutdown = async () => {
        if (stopping) return
        stopping = true
        await gateway.stop().catch(() => {})
        await rm(stateDir, { recursive: true, force: true }).catch(() => {})
        process.exit(0)
      }
      process.once('SIGINT', () => { void shutdown() })
      process.once('SIGTERM', () => { void shutdown() })
      return
    } catch (error) {
      await gateway.stop().catch(() => {})
      await rm(stateDir, { recursive: true, force: true }).catch(() => {})
      throw error
    }
  }

  const isolation = await createIsolation()
  const distDir = join(isolation.root, 'dist')
  const scenarioPath = join(isolation.root, 'scenario.json')
  const dumpPath = join(isolation.root, 'fake-agy-dump.json')
  const gatewayLogPath = join(isolation.root, 'gateway.log')
  const wireLogPath = join(isolation.root, 'wire.log')

  try {
    await cp(webDistSource, distDir, { recursive: true })
    const initial = buildFuzzScenario('normal')
    await writeScenarioAtomically(scenarioPath, initial.scenario)

    const [proxyPort, opsPort] = await Promise.all([allocateFreePort(), allocateFreePort()])
    const proxyOrigin = `http://127.0.0.1:${proxyPort}`
    const opsToken = randomBytes(24).toString('base64url')

    let logWriteChain = Promise.resolve()
    const server = await startIsolatedServer(isolation, 'http://127.0.0.1:9000', {
      routerEnabled: true,
      workerSlots: 2,
      ops: { port: opsPort, token: opsToken, publicOrigin: proxyOrigin },
      fakeAgy: { scenarioPath, dumpPath, gateDir: isolation.gateDir },
      fakeWireLog: wireLogPath,
      onOutput(chunk) {
        logWriteChain = logWriteChain.then(() => appendFile(gatewayLogPath, chunk, { mode: 0o600 })).catch(() => {})
      },
    })

    const pairing = await issueOpsPairing(opsPort, opsToken, proxyOrigin, 'UI Fuzz Owner', 'owner')

    const state: SandboxState = {
      runId,
      mode: 'fake-agy',
      pid: process.pid,
      startedAtMs: Date.now(),
      gatewayUrl: server.url,
      authToken: server.authToken,
      opsPort,
      opsToken,
      proxyPort,
      proxyOrigin,
      distDir,
      scenarioPath,
      gateDir: isolation.gateDir,
      gatewayLogPath,
      wireLogPath,
      lastGateName: initial.gateName,
      lastLogOffset: 0,
    }
    await saveSandboxState(statePath, state)
    await writeFile(latestPointerPath, JSON.stringify({ runId, statePath }, null, 2), { mode: 0o600 })
    await chmod(latestPointerPath, 0o600).catch(() => {})

    const recommendedProxyArgs = [
      `--port ${proxyPort}`,
      `--static-dir ${distDir}`,
      `--target ${server.url}`,
      '--api-prefix /api,/health,/ws,/mcp-oauth/callback',
      '--ws-mitm-path /ws',
      `--pass-heartbeat '"type":"ping"','"type":"pong"'`,
    ].join(' ')

    process.stdout.write(JSON.stringify({
      ready: true,
      runId,
      proxyPort,
      proxyOrigin,
      gatewayUrl: server.url,
      distDir,
      pairingCode: pairing.pairing,
      recommendedProxyArgs,
      streamHints: {
        primary: '"type":"reply.preview"',
        subsession: '"type":"turn.stream"',
        permission: '"type":"permission.updated"',
        finalMessage: '"type":"message.created"',
        recommendedHoldTimeoutMs: 90000,
      },
    }) + '\n')

    let stopping = false
    const shutdown = async () => {
      if (stopping) return
      stopping = true
      await server.stop('SIGTERM', 3000).catch(() => {})
      await logWriteChain
      await isolation.cleanup().catch(() => {})
      await rm(stateDir, { recursive: true, force: true }).catch(() => {})
      process.exit(0)
    }
    process.once('SIGINT', () => { void shutdown() })
    process.once('SIGTERM', () => { void shutdown() })
  } catch (error) {
    await isolation.cleanup().catch(() => {})
    await rm(stateDir, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

async function main() {
  const [, , subcmd, ...rawArgs] = process.argv
  if (!subcmd || subcmd === '--help' || subcmd === '-h') {
    process.stdout.write([
      'Usage: ui-fuzz-sandbox.ts <command> [options]',
      'Commands:',
      '  start         Start foreground isolated Hachimi gateway + frozen dist + preallocated proxyPort',
      '  xray          Read isolated gateway REST state, gateway stderr delta, and ACP wire log tail',
      '  next-turn     Atomically switch fake-agy scenario profile (normal|approval|slow-gate|report|subtask)',
      '  release-gate  Release pending fake-agy gate (--name <gate> or latest)',
      '  pair          Issue an additional one-time pairing code bound to proxyOrigin',
      '  stop          Stop running sandbox process',
    ].join('\n') + '\n')
    return
  }

  if (subcmd === 'start') {
    await runStart(rawArgs)
    return
  }

  if (subcmd === 'xray') {
    const { values } = parseArgs({ args: rawArgs, options: { 'run-id': { type: 'string' } } })
    const { statePath, state } = await loadSandboxState(values['run-id'])
    process.stdout.write(JSON.stringify(await collectXray(state, statePath), null, 2) + '\n')
    return
  }

  if (subcmd === 'next-turn') {
    const profile = rawArgs[0] as FuzzScenarioProfile | undefined
    const rest = rawArgs.slice(1)
    if (!profile || !['normal', 'approval', 'slow-gate', 'report', 'subtask'].includes(profile)) {
      throw new Error('Usage: next-turn <normal|approval|slow-gate|report|subtask> [--run-id <id>]')
    }
    const { values } = parseArgs({ args: rest, options: { 'run-id': { type: 'string' } } })
    const { statePath, state } = await loadSandboxState(values['run-id'])
    if (!state.scenarioPath) throw new Error('next-turn is only supported in fake-agy mode')
    const built = buildFuzzScenario(profile)
    await writeScenarioAtomically(state.scenarioPath, built.scenario)
    await saveSandboxState(statePath, { ...state, lastGateName: built.gateName })
    process.stdout.write(JSON.stringify({ ok: true, profile, gateName: built.gateName }) + '\n')
    return
  }

  if (subcmd === 'release-gate') {
    const { values } = parseArgs({
      args: rawArgs,
      options: {
        'run-id': { type: 'string' },
        name: { type: 'string' },
      },
    })
    const { state } = await loadSandboxState(values['run-id'])
    if (!state.gateDir) throw new Error('release-gate is only supported in fake-agy mode')
    const gate = values.name || state.lastGateName
    if (!gate) throw new Error('No gate name provided and no active lastGateName recorded')
    await writeFile(join(state.gateDir, `${gate}.release`), 'release\n')
    process.stdout.write(JSON.stringify({ released: true, gate }) + '\n')
    return
  }

  if (subcmd === 'pair') {
    const { values } = parseArgs({
      args: rawArgs,
      options: {
        'run-id': { type: 'string' },
        label: { type: 'string', default: 'UI Fuzz Device' },
        role: { type: 'string', default: 'owner' },
      },
    })
    const role = values.role === 'device' ? 'device' : 'owner'
    const { state } = await loadSandboxState(values['run-id'])
    const pairing = state.mode === 'real-agy'
      ? await issueLocalPairing(state.gatewayUrl, state.authToken, state.proxyOrigin, values.label, role)
      : await issueOpsPairing(state.opsPort!, state.opsToken!, state.proxyOrigin, values.label, role)
    process.stdout.write(JSON.stringify({ pairingCode: pairing.pairing, url: state.proxyOrigin, role }) + '\n')
    return
  }

  if (subcmd === 'stop') {
    const { values } = parseArgs({ args: rawArgs, options: { 'run-id': { type: 'string' } } })
    const { state } = await loadSandboxState(values['run-id'])
    let stopped = false
    if (state.pid > 1) {
      try {
        process.kill(state.pid, 'SIGTERM')
        stopped = true
      } catch {
        // Already exited.
      }
    }
    process.stdout.write(JSON.stringify({ stopped, runId: state.runId }) + '\n')
    return
  }

  throw new Error(`Unknown command: ${subcmd}`)
}

if (import.meta.main) {
  await main()
}
