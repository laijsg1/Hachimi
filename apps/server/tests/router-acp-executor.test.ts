import { residentFixture } from './support/resident-fixture.ts'
import { randomUUID } from 'node:crypto'
import { chmodSync, realpathSync, statSync } from 'node:fs'
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { pipeline } from 'node:stream/promises'
import { expect, it } from 'vitest'
import type { TurnV2 } from '@hachimi/protocol'
import { classifyRouterAcpError, RouterToolForbiddenError } from '../src/acp/failure-diagnostics.ts'
import { launchAcpProcess } from '../src/acp/process-launcher.ts'
import { ModelTierChannel } from '../src/acp/model-tier-channel.ts'
import { RouterAcpExecutor } from '../src/acp/router-acp-executor.ts'
import { localRouterTransport } from '../src/acp/router-local-transport.ts'
import { routerRoundWire } from '../src/acp/router-round-wire.ts'
import { createSessionCache, prepareSessionCacheRoot } from '../src/acp/session-cache-home.ts'
import type { RouterContinuation, RouterSetup } from '../src/acp/router-acp-executor.ts'
import { agyCliDir, routerTokenName } from '../src/acp/router-credentials.ts'
import { macRouterProfile, prepareRouterCwd, readRouterAgentProfile, readRouterPromptBody, routerAgentDefinition, routerGatePath, routerHooksConfig, routerSeatbeltProfile, zeroToolAgentProfile } from '../src/acp/router-profile.ts'
import { assertRouterCwd, diagnoseRouterWireToolRejection, isAllowedRouterCoordCall, isAllowedRouterSchemaRead, isAllowedRouterWireTool, routerAgentArgs, routerAgentName, routerArgs, routerLaunchArgs, scopedRouterInput, zeroToolAgentArgs, zeroToolAgentName, zeroToolPrompt } from '../src/acp/scoped-router.ts'
import type { ModelTierDiagnostic, RouterToolRejection, RouterToolRejectionDetail, RouterToolRejectionReason } from '../src/observability-types.ts'
import { fixtureGatewayRouter } from '../src/services/gateway-router.ts'
import { createMemoryBudget, gatewayReserveBytes, routerReserveBytes } from '../src/services/memory-budget.ts'
import { modelIntentVerifier, verifyRouterIntent } from '../src/services/router-intent-guard.ts'
import { createRouterCoordServer } from '../src/services/router-coord-server.ts'
import { routerToolNames } from '../src/services/router-tools.ts'

const microUsage = { role: 'micro', origin: 'router_intent' } as const

const fake = new URL('../../../tools/fake-agy/src/main.ts', import.meta.url)
const worker = { id: 'router', sessionId: 'primary', userMessageId: 'user', generation: 1, runEpoch: 'epoch' }
const poll = { timeout: 2000, interval: 10 }
type Options = ConstructorParameters<typeof RouterAcpExecutor>[2]

async function usingRouter(spec: object, run: (harness: Awaited<ReturnType<typeof routerFixture>>) => Promise<void>, options?: Options) {
  const harness = await routerFixture(spec, options)
  try { await run(harness) }
  finally { await harness.close() }
}

async function routerFixture(spec: object, options?: Options) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-router-test-')))
  const cwd = await prepareRouterCwd(dir)
  const path = join(dir, 'fixture.json')
  const dumpPath = join(dir, 'dump')
  const wireLog = join(dir, 'wire')
  await writeFile(path, JSON.stringify(spec))
  const coord = await createRouterCoordServer()
  const cache = createSessionCache(await prepareSessionCacheRoot(dir, 'router'))
  let launches = 0
  let firstOutput: Readable | undefined
  const memory = { hostMemAvailable: gatewayReserveBytes + 2000, cgroupAvailable: Infinity }
  const budget = createMemoryBudget({ probe: () => memory, startupPeakBytes: 150, steadyBytes: 150, routerBytes: 20, maxPhysicalWorkerSlots: 2 })
  const router = new RouterAcpExecutor({
    cwd, port: coord.port, available: () => true,
    async launch(_signal, _mode, activation) {
      launches++
      const storage = activation && await cache.activate(activation, true)
      const transport = launchAcpProcess({
        executable: process.execPath, cwd, home: storage?.home ?? dir, args: [fileURLToPath(fake), ...routerArgs],
        fakeAgy: { scenarioPath: path, dumpPath, gateDir: dir, wireLog },
      }, true)
      firstOutput ??= transport.stdout
      return storage ? { ...transport, seal: storage.finish, drained: () => true } : transport
    },
    async cleanup() {},
  }, budget.reserveRouterResident, options)
  return {
    dir, cwd, coord, router, budget, memory,
    get launches() { return launches },
    failFirstTransport() { firstOutput?.emit('error', new Error('late transport failure')) },
    staleFrames(frames: object[]) {
      for (const value of frames) firstOutput?.emit('data', Buffer.from(JSON.stringify(value) + '\n'))
    },
    async wire() { return readFile(wireLog, 'utf8') },
    async run(userText: string, signal = new AbortController().signal, disconnected = () => {}, onPolicyViolation?: (reason: string) => void, continuation?: RouterContinuation) {
      const release = budget.reserveRouter()
      if (!release) throw new Error('Router contention')
      const round = coord.issue(worker as Parameters<typeof coord.issue>[0], signal, () => true, () => [], disconnected)
      const seen: string[] = []
      try {
        const status = await router.execute({ mode: 'coord', usage: { role: 'router', origin: 'router_coord' }, blocks: [{ type: 'text', text: userText }], coordination: round.server,
          signal, onPolicyViolation, continuation, text: (delta) => seen.push(delta), onDisconnected: () => { round.revoke(); disconnected() } })
        return { status, seen }
      } finally { round.revoke(); release() }
    },
    async close() {
      await Promise.all([router.close(), coord.close()])
      await rm(dir, { recursive: true, force: true })
    },
  }
}

it('reuses a single process across new sessions, re-reads thought options and rotates at the session limit', async () => {
  const offers: [string | null, string | null, string | null | undefined][] = []
  await usingRouter({ steps: [] }, async (f) => {
    for (let i = 0; i < 32; i++) {
      expect((await f.run('round ' + i)).status).toBe('completed')
      expect(f.budget.routerResidentBytes).toBe(i === 31 ? 0 : 20)
    }
    expect(f.launches).toBe(1)
    expect(offers).toEqual(Array.from({ length: 32 }, () => ['gemini-4-neon', 'medium', 'default']))
    const sessions = (await f.wire()).trim().split('\n').map((line) => JSON.parse(JSON.parse(line).line))
      .filter((frame) => frame.method === 'session/new')
    expect(sessions).toHaveLength(32)
    for (const session of sessions) {
      expect(session.params._meta).toEqual({ antigravity: { systemPrompt: { append: readRouterPromptBody() } } })
    }
    expect(await f.wire()).not.toContain('session/set_mode')
    expect(await f.wire()).toContain('effort')
    expect((await f.run('after rotation')).status).toBe('completed')
    expect(f.launches).toBe(2)
  }, { onNegotiated: (offer) => offers.push([offer.model, offer.thoughtLevel, 'modeId' in offer ? String(offer.modeId) : undefined]) })
})

it('ignores a late error from a retired transport during replacement', async () => {
  let failRetired: (() => void) | undefined
  await usingRouter({ steps: [] }, async (f) => {
    expect((await f.run('first process')).status).toBe('completed')
    await f.router.retire()
    failRetired = f.failFirstTransport
    let disconnected = 0
    expect((await f.run('replacement', undefined, () => { disconnected++ })).status).toBe('completed')
    expect(f.launches).toBe(2)
    expect(disconnected).toBe(0)
  }, { onNegotiated: () => failRetired?.() })
})

it('falls back to an offered model family when requested preferences are absent', async () => {
  await usingRouter({ steps: [] }, async (f) => {
    expect((await f.run('round')).status).toBe('completed')
    expect(await f.wire()).toContain('gemini-4-neon')
  }, { model: 'missing', thought: 'missing' })
})

it('runs Hydrogen inference with an empty manifest and retires the process on tool activity', async () => {
  const reply = { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '```json\n{"intent":"none"}\n```' } } }
  const offers: [string | null, string | null][] = []
  await usingRouter({ steps: [reply], variants: [{ startsWith: 'unexpected tool', steps: [
    { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: '1', name: 'mcp_hachimi_coord_list_workers' } }, reply,
  ] }] }, async (f) => {
    const channel = new ModelTierChannel(f.router)
    const signal = new AbortController().signal
    expect(await channel.infer('hydrogen', 'classify intent', signal, microUsage, 'foreground')).toBe('{"intent":"none"}')
    expect(await channel.infer('hydrogen', 'unexpected tool', signal, microUsage, 'foreground')).toBeUndefined()
    const sessions = (await f.wire()).trim().split('\n').map((line) => JSON.parse(JSON.parse(line).line))
      .filter((frame) => frame.method === 'session/new')
    expect(sessions.map(({ params }) => params)).toEqual(Array.from({ length: 2 }, () => ({
      cwd: f.cwd, mcpServers: [], _meta: { antigravity: { systemPrompt: { append: zeroToolPrompt } } },
    })))
    expect(offers).toEqual([['gemini-4-hydrogen', 'low'], ['gemini-4-hydrogen', 'low']])
    for (const frame of ['config_option_update', 'available_commands_update', 'session_info_update']) {
      expect(await f.wire()).toContain(frame)
    }
    expect(f.budget.routerResidentBytes).toBe(0)
  }, { onNegotiated: ({ model, thoughtLevel }) => offers.push([model, thoughtLevel]) })
})

it.each([
  [{ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: '1', name: 'run_command' } }, 'router_tool_forbidden'],
  [{ type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: '1', name: 'mcp_hachimi_coord_list_workers' } }, 'router_tool_forbidden'],
  [{ type: 'update', update: { sessionUpdate: 'current_mode_update', currentModeId: 'plan' } }, 'router_mode_forbidden'],
  [{ type: 'update', update: { sessionUpdate: 'current_mode_update' } }, 'router_mode_forbidden'],
  [{ type: 'router_tool', name: 'stop_worker', callId: '1', input: {} }, 'router_update_forbidden'],
  [{ type: 'fault', mode: 'invalid_json' }, 'router_wire_invalid'],
])('reports %j as a policy violation and retires the process (%s)', async (entry, reason) => {
  await usingRouter({ steps: [], variants: [{ startsWith: 'fail', steps: [entry] }] }, async (f) => {
    let disconnected = 0
    const violations: string[] = []
    expect((await f.run('fail', undefined, () => { disconnected++ }, (violation) => violations.push(violation))).status).toBe('cancelled')
    expect(disconnected).toBeGreaterThan(0)
    expect(violations).toEqual([reason])
    expect(f.budget.routerResidentBytes).toBe(0)
    expect((await f.run('next')).status).toBe('completed')
    expect(f.launches).toBe(2)
  })
})

it('permits only canonical coordination names and records a denied permission request', async () => {
  const options = [{ kind: 'allow_always', optionId: 'always', name: 'Always' }, { kind: 'allow_once', optionId: 'once', name: 'Once' }]
  const permission = (name: string, expect: object) => ({ type: 'permission', toolCall: { toolCallId: '1', name }, options, expect })
  await usingRouter({ steps: [], variants: [
    { startsWith: 'allow', steps: [permission('mcp_hachimi_coord_list_workers', { outcome: 'selected', optionId: 'once' })] },
    { startsWith: 'deny', steps: [permission('mcp_hachimi_coord_1a2b3c4d.list_workers', { outcome: 'cancelled' })] },
  ] }, async (f) => {
    expect((await f.run('allow')).status).toBe('completed')
    const violations: string[] = []
    expect((await f.run('deny', undefined, undefined, (reason) => violations.push(reason))).status).toBe('cancelled')
    expect(violations).toEqual(['router_permission_forbidden'])
    expect(f.budget.routerResidentBytes).toBe(0)
    expect(await f.wire()).toMatch(/direction":"in.*outcome.*cancelled/u)
    expect((await f.run('after')).status).toBe('completed')
    expect(f.launches).toBe(2)
  })
})

it('supports agy 1.5.26 lazy MCP call_mcp_tool and schema read_file while rejecting foreign targets and traversal', async () => {
  const schemaPath = '/Users/test/.gemini/antigravity-cli/mcp/hachimi_coord/dispatch_worker.json'
  const hashedSchemaPath = '/var/lib/hachimi/.gemini/antigravity-cli/mcp/hachimi_coord_1a2b3c4d/read_task_thread.json'
  expect(isAllowedRouterCoordCall('call_mcp_tool', { ServerName: 'hachimi_coord', ToolName: 'dispatch_worker', Arguments: {} })).toBe(true)
  expect(isAllowedRouterCoordCall('call_mcp_tool', { ServerName: 'hachimi_coord_0bcf4a16', ToolName: 'list_workers' })).toBe(true)
  expect(isAllowedRouterCoordCall('call_mcp_tool', { ServerName: 'other_server', ToolName: 'dispatch_worker' })).toBe(false)
  expect(isAllowedRouterCoordCall('call_mcp_tool', { ServerName: 'hachimi_coord', ToolName: 'mount_desktop' })).toBe(false)
  expect(isAllowedRouterCoordCall('read_file', { Path: schemaPath })).toBe(false)
  expect(isAllowedRouterSchemaRead('read_file', { Path: schemaPath })).toBe(true)
  expect(isAllowedRouterSchemaRead('read_file', { Path: hashedSchemaPath })).toBe(true)
  expect(isAllowedRouterSchemaRead('read_file', { Path: '/Users/test/../.gemini/antigravity-cli/mcp/hachimi_coord/dispatch_worker.json' })).toBe(false)
  expect(isAllowedRouterSchemaRead('read_file', { Path: '/Users/test/.gemini/antigravity-cli/mcp/other/dispatch_worker.json' })).toBe(false)
  expect(isAllowedRouterSchemaRead('read_file', { Path: '/Users/test/.gemini/antigravity-cli/mcp/hachimi_coord/other.json' })).toBe(false)
  expect(isAllowedRouterSchemaRead('read_file', { Path: '/etc/passwd' })).toBe(false)
  expect(isAllowedRouterWireTool('call_mcp_tool', { ServerName: 'hachimi_coord', ToolName: 'recall_context' })).toBe(true)
  expect(isAllowedRouterWireTool('read_file', { Path: schemaPath })).toBe(true)

  const options = [{ kind: 'allow_once', optionId: 'once', name: 'Once' }]
  await usingRouter({ steps: [], variants: [
    { startsWith: 'lazy-allow', steps: [
      { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'schema', name: 'get_mcp_tool_schema', rawInput: { ServerName: 'hachimi_coord', ToolName: 'memory' } } },
      { type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'schema', name: 'get_mcp_tool_schema', status: 'completed' } },
      { type: 'mcp_call', server: 'hachimi_coord', name: 'memory', lazy: true, arguments: { action: 'add', target: 'user', content: 'ACP memory fixture' }, expect: '[]' },
      { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'read-1', name: 'read_file', args: { Path: schemaPath } } },
      { type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'read-1', name: 'read_file', status: 'completed' } },
      { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'mcp-1', name: 'call_mcp_tool', rawInput: { ServerName: 'hachimi_coord', ToolName: 'dispatch_worker', Arguments: { task: 'x' } } } },
      { type: 'permission', toolCall: { toolCallId: 'mcp-1', name: 'call_mcp_tool', args: { ServerName: 'hachimi_coord', ToolName: 'dispatch_worker', Arguments: { task: 'x' } } }, options, expect: { outcome: 'selected', optionId: 'once' } },
      { type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'mcp-1', name: 'call_mcp_tool', status: 'completed' } },
    ] },
    { startsWith: 'lazy-perm-raw', steps: [
      { type: 'permission', toolCall: { toolCallId: 'mcp-2', name: 'call_mcp_tool', rawInput: { ServerName: 'hachimi_coord_1a2b3c4d', ToolName: 'list_workers' } }, options, expect: { outcome: 'selected', optionId: 'once' } },
    ] },
    { startsWith: 'bad-server', steps: [
      { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'bad-1', name: 'call_mcp_tool', args: { ServerName: 'foreign_mcp', ToolName: 'list_workers' } } },
    ] },
    { startsWith: 'bad-tool', steps: [
      { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'bad-2', name: 'call_mcp_tool', args: { ServerName: 'hachimi_coord', ToolName: 'run_command' } } },
    ] },
    { startsWith: 'bad-read-path', steps: [
      { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'bad-3', name: 'read_file', args: { Path: '/etc/passwd' } } },
    ] },
    { startsWith: 'bad-read-traversal', steps: [
      { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'bad-4', name: 'read_file', args: { Path: '/Users/test/a/../.gemini/antigravity-cli/mcp/hachimi_coord/dispatch_worker.json' } } },
    ] },
    { startsWith: 'bad-perm-server', steps: [
      { type: 'permission', toolCall: { toolCallId: 'bad-5', name: 'call_mcp_tool', rawInput: { ServerName: 'other_mcp', ToolName: 'list_workers' } }, options, expect: { outcome: 'cancelled' } },
    ] },
    { startsWith: 'bad-perm-read', steps: [
      { type: 'permission', toolCall: { toolCallId: 'bad-6', name: 'read_file', args: { Path: schemaPath } }, options, expect: { outcome: 'cancelled' } },
    ] },
    { startsWith: 'bad-update-args', steps: [
      { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'mcp-u1', name: 'call_mcp_tool', args: { ServerName: 'hachimi_coord', ToolName: 'list_workers' } } },
      { type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'mcp-u1', name: 'call_mcp_tool', args: { ServerName: 'other_mcp', ToolName: 'list_workers' } } },
    ] },
    { startsWith: 'bad-update-name', steps: [
      { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'mcp-u2', name: 'call_mcp_tool', args: { ServerName: 'hachimi_coord', ToolName: 'list_workers' } } },
      { type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'mcp-u2', name: 'run_command' } },
    ] },
  ] }, async (f) => {
    expect((await f.run('lazy-allow')).status).toBe('completed')
    expect((await f.run('lazy-perm-raw')).status).toBe('completed')
    expect(f.launches).toBe(1)

    for (const [prompt, expectedReason] of [
      ['bad-server', 'router_tool_forbidden'],
      ['bad-tool', 'router_tool_forbidden'],
      ['bad-read-path', 'router_tool_forbidden'],
      ['bad-read-traversal', 'router_tool_forbidden'],
      ['bad-perm-server', 'router_permission_forbidden'],
      ['bad-perm-read', 'router_permission_forbidden'],
      ['bad-update-args', 'router_tool_forbidden'],
      ['bad-update-name', 'router_tool_forbidden'],
    ] as const) {
      const violations: string[] = []
      expect((await f.run(prompt, undefined, undefined, (reason) => violations.push(reason))).status).toBe('cancelled')
      expect(violations).toEqual([expectedReason])
    }
  })

  const gatePath = fileURLToPath(new URL('../../../deploy/hachimi-router-gate.mjs', import.meta.url))
  const runRouterGate = async (toolCall: object) => {
    const child = launchAcpProcess({ executable: process.execPath, args: [gatePath], cwd: process.cwd(), environment: {} }, true)
    let stdout = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
    child.stdin.end(JSON.stringify({ hookEventName: 'PreToolUse', toolCall }))
    try {
      expect((await child.closed).code).toBe(0)
      return JSON.parse(stdout) as { decision: string }
    } finally {
      await child.stop()
    }
  }
  expect(await runRouterGate({ name: 'call_mcp_tool', args: { ServerName: 'hachimi_coord', ToolName: 'dispatch_worker', Arguments: {} } })).toEqual({ decision: 'allow' })
  expect(await runRouterGate({ name: 'call_mcp_tool', args: { ServerName: 'hachimi_coord_1a2b3c4d', ToolName: 'read_task_thread' } })).toEqual({ decision: 'allow' })
  expect(await runRouterGate({ name: 'read_file', args: { Path: schemaPath } })).toEqual({ decision: 'allow' })
  expect(await runRouterGate({ name: 'read_file', args: { Path: hashedSchemaPath } })).toEqual({ decision: 'allow' })
  for (const denied of [
    { name: 'call_mcp_tool', args: { ServerName: 'other_server', ToolName: 'dispatch_worker' } },
    { name: 'call_mcp_tool', args: { ServerName: 'hachimi_coord', ToolName: 'mount_desktop' } },
    { name: 'call_mcp_tool' },
    { name: 'read_file', args: { Path: '/etc/passwd' } },
    { name: 'read_file', args: { Path: '/Users/test/../.gemini/antigravity-cli/mcp/hachimi_coord/dispatch_worker.json' } },
    { name: 'read_file', args: { Path: '/Users/test/.gemini/antigravity-cli/mcp/hachimi_coord/other.json' } },
    { name: 'read_file' },
  ]) {
    expect(await runRouterGate(denied)).toEqual({
      decision: 'deny',
      reason: 'Tool disabled in Hachimi Router; use hachimi_coord tools or reply directly.',
    })
  }
}, 20_000)

it('keeps a gracefully cancelled process warm, kills a stuck cancellation, and returns idle memory', async () => {
  await usingRouter({ steps: [], variants: [
    { startsWith: 'grace', steps: [{ type: 'gate', name: 'grace' }] },
    { startsWith: 'stuck', steps: [{ type: 'gate', name: 'stuck' }], stuckCancel: true },
  ] }, async (f) => {
    for (const gate of ['grace', 'stuck']) {
      const controller = new AbortController()
      const current = f.run(gate, controller.signal)
      await expect.poll(() => readFile(join(f.dir, gate + '.reached'), 'utf8').catch(() => undefined), poll).toBe('')
      controller.abort()
      expect((await current).status).toBe('cancelled')
      expect(f.budget.routerResidentBytes).toBe(gate === 'grace' ? 20 : 0)
    }
    expect(f.launches).toBe(1)
    expect((await f.run('next')).status).toBe('completed')
    await expect.poll(() => f.budget.routerResidentBytes, poll).toBe(0)
  }, { idleMs: 150, cancelMs: 60 })
})

it('blocks authentication, cwd drift, foreign MCP, and truncated frames before forwarding bytes', async () => {
  await usingRouter({ steps: [] }, async (f) => {
    const frame = (method: string, params?: object) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n'
    for (const invalid of [frame('authenticate'), frame('logout'), frame('session/set_mode'),
      frame('session/new', { cwd: f.dir, mcpServers: [] }), frame('session/new', { cwd: f.cwd, mcpServers: [] }), '{']) {
      const gate = scopedRouterInput(f.cwd, f.coord.port)
      await expect(pipeline(Readable.from([Buffer.from(invalid)]), gate)).rejects.toThrow()
    }
    const grant = f.coord.issue(worker as Parameters<typeof f.coord.issue>[0], new AbortController().signal, () => true, () => [], () => {})
    const append = readRouterPromptBody()
    const valid = frame('session/new', { cwd: f.cwd, mcpServers: [grant.server], _meta: { antigravity: { systemPrompt: { append } } } })
    const gate = scopedRouterInput(f.cwd, f.coord.port, undefined, append)
    const output: Buffer[] = []
    gate.on('data', (chunk: Buffer) => output.push(chunk))
    await pipeline(Readable.from([Buffer.from(valid.slice(0, 20)), Buffer.from(valid.slice(20))]), gate)
    expect(Buffer.concat(output).toString()).toBe(valid)
    grant.revoke()
    const other = join(f.dir, 'foreign')
    await mkdir(other)
    await symlink(f.cwd, join(other, 'router-empty'))
    expect(() => assertRouterCwd(join(other, 'router-empty'))).toThrow('router_cwd_invalid')
  })
})

it('reserves 288 MiB while resident, refuses under pressure, and allows Router with all Worker slots occupied', async () => {
  expect(routerReserveBytes).toBe(288 * 1024 ** 2)
  await usingRouter({ steps: [] }, async (f) => {
    const one = f.budget.reserveWorker()
    const two = f.budget.reserveWorker()
    expect(one && two).toBeTypeOf('function')
    expect(f.budget.reserveWorker()).toBeUndefined()
    expect((await f.run('full')).status).toBe('completed')
    expect(f.budget.reserveExclusive(true)).toBeUndefined()
    expect(f.budget.routerResidentBytes).toBe(20)
    f.memory.hostMemAvailable = gatewayReserveBytes + 610
    expect(f.budget.reserveRouter()).toBeUndefined()
    expect(f.budget.routerResidentBytes).toBe(20)
    expect(f.budget.reserveRouter()).toBeUndefined()
    one?.()
    two?.()
    const round = f.budget.reserveRouter()
    expect(f.budget.reserveExclusive()).toBeUndefined()
    const maintenance = f.budget.reserveExclusive(true)
    expect(maintenance).toBeTypeOf('function')
    expect(f.budget.reserveRouter()).toBeUndefined()
    round?.()
    maintenance?.()
    expect((await f.run('after maintenance')).status).toBe('completed')
    await f.router.retire()
    expect(f.budget.routerResidentBytes).toBe(0)
  })
})

it.each(['accept-edits', 'plan', 'unconfirmed'])('rejects session mode %s before prompting', async (sessionMode) => {
  await usingRouter({ steps: [], sessionMode }, async (f) => {
    const violations: string[] = []
    expect((await f.run('reject', undefined, undefined, (reason) => violations.push(reason))).status).toBe('cancelled')
    expect(violations).toEqual(['router_mode_forbidden'])
    expect((await f.wire()).includes('session/prompt')).toBe(false)
    expect(f.budget.routerResidentBytes).toBe(0)
  })
})

it('validates Router append metadata at every nesting level', async () => {
  const append = 'only this role prompt'
  await usingRouter({ steps: [] }, async (f) => {
    const grant = f.coord.issue(worker as Parameters<typeof f.coord.issue>[0], new AbortController().signal, () => true, () => [], () => {})
    const meta = { antigravity: { systemPrompt: { append } } }
    const base = { cwd: f.cwd, mcpServers: [grant.server] }
    const send = (params: object) => pipeline(
      Readable.from([Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params }) + '\n')]),
      scopedRouterInput(f.cwd, f.coord.port, undefined, append).resume(),
    )
    await expect(send(base)).rejects.toThrow('router_session_forbidden')
    await expect(send({ ...base, _meta: meta })).resolves.toBeUndefined()
    for (const invalid of [null, [], {}, { ...meta, extra: true }, { antigravity: { extra: true, ...meta.antigravity } },
      { antigravity: { systemPrompt: { append, replace: 'other' } } }, { antigravity: { systemPrompt: { append: 'other' } } }]) {
      await expect(send({ ...base, _meta: invalid })).rejects.toThrow('router_session_forbidden')
    }
    expect((await f.run('prompt override')).status).toBe('completed')
    expect((await f.wire()).trim().split('\n').map((line) => JSON.parse(JSON.parse(line).line))
      .find((frame) => frame.method === 'session/new')?.params._meta).toEqual(meta)
    grant.revoke()
  }, { systemPromptAppend: append })
})

it.each([
  [{ routerModelMenu: ['gemini-4-hydrogen'] }, 'gemini-4-hydrogen', 'low', ['model_not_offered', 'effort_not_offered']],
  [{ routerNeonMedium: false }, 'gemini-4-neon', 'low', ['effort_not_offered']],
])('negotiates offered fallbacks on the zero-tool lane (%j)', async (spec, model, thoughtLevel, fallback) => {
  const offers: unknown[] = []
  const timings: unknown[] = []
  await usingRouter({ ...spec, steps: [] }, async (f) => {
    const channel = new ModelTierChannel(f.router)
    expect(await channel.infer('neon', 'fall back', new AbortController().signal, microUsage)).toBe('')
    expect(offers).toEqual([{ model, thoughtLevel, fallback }])
    expect(timings).toEqual([{ tier: 'neon', mode: 'zero_tool', sessionSetupMs: expect.any(Number), promptMs: expect.any(Number) }])
    expect(await f.wire()).toContain('session/prompt')
  }, {
    onTiming: (timing) => timings.push(timing),
    onNegotiated: ({ model, thoughtLevel, fallback }) => offers.push({ model, thoughtLevel, fallback }),
  })
})

it('keeps zero-tool inference pending when no model is reported', async () => {
  await usingRouter({ routerHideConfig: true, steps: [] }, async (f) => {
    const channel = new ModelTierChannel(f.router)
    expect(await channel.infer('neon', 'no confirmed model', new AbortController().signal, microUsage)).toBeUndefined()
    expect(await f.wire()).not.toContain('session/prompt')
    expect(f.budget.routerResidentBytes).toBe(0)
  }, { modelRetryDelaysMs: [1, 2, 4] })
})

it('recycles the hot process when negotiation omits offer.model instead of keeping it sticky', async () => {
  const offers: (string | null)[] = []
  await usingRouter({ routerHideConfig: true, steps: [] }, async (f) => {
    expect((await f.run('coord without model')).status).toBe('completed')
    expect(f.launches).toBe(1)
    expect(f.budget.routerResidentBytes).toBe(0)

    const channel = new ModelTierChannel(f.router)
    expect(await channel.infer('neon', 'zero tool without model', new AbortController().signal, microUsage)).toBeUndefined()
    expect(f.launches).toBe(5)
    expect(f.budget.routerResidentBytes).toBe(0)

    await writeFile(join(f.dir, 'fixture.json'), JSON.stringify({ routerHideConfig: false, steps: [] }))
    expect((await f.run('coord with model')).status).toBe('completed')
    expect(f.launches).toBe(6)
    expect(f.budget.routerResidentBytes).toBe(20)
    expect(offers).toEqual([null, null, 'gemini-4-neon'])
  }, { onNegotiated: (offer) => offers.push(offer.model), modelRetryDelaysMs: [1, 2, 4] })
})

it('verifies a worker target after a cold Hydrogen ACP start taking 2500ms', async () => {
  const worker = { turnId: 'worker-id', generation: 1, originUserText: 'Prepare draft' }
  await usingRouter({ startupDelayMs: 2500, steps: [], variants: [{ channel: 'intent', steps: [
    { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: {
      type: 'text', text: '```json\n{"intent":"stop","targetTurnId":"worker-id"}\n```',
    } } },
  ] }] }, async (f) => {
    const channel = new ModelTierChannel(f.router)
    const control = await verifyRouterIntent({
      version: 1, sourceMessageId: 'user-id', replyToMessageId: null,
      originUserText: 'Please stop preparing the draft', activeWorkers: [worker], referencedWorker: null,
    }, new AbortController().signal, modelIntentVerifier(channel), microUsage)
    expect(control).toMatchObject({ outcome: 'control', control: { intent: 'stop', turnId: worker.turnId, generation: 1 } })
  })
}, 10000)

it('cancels timed-out background inference and ignores late text from its session', async () => {
  const late = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'stale' } }
  await usingRouter({ steps: [], variants: [
    { startsWith: 'deadline', steps: [{ type: 'gate', name: 'deadline' }] },
    { startsWith: 'fresh', steps: [{ type: 'previous_update', update: late },
      { type: 'update', update: { ...late, content: { type: 'text', text: 'fresh' } } }] },
  ] }, async (f) => {
    const channel = new ModelTierChannel(f.router)
    const signal = new AbortController().signal
    const received = await channel.infer('hydrogen', 'warm', signal, microUsage)
    expect(received).toBe('')
    expect(await channel.execute({ mode: 'zero_tool', usage: microUsage, tier: 'hydrogen', signal,
      blocks: [{ type: 'text', text: 'deadline' }], text: () => { throw new Error('Unexpected text') },
    }, 'background', 2000)).toBe('cancelled')
    expect(await f.wire()).toContain('session/cancel')
    expect(await channel.infer('neon', 'fresh', signal, microUsage)).toBe('fresh')
    expect(f.launches).toBe(1)
  })
})

it('rejects a permission request from a zero-tool session before any text can be used', async () => {
  const offers = [{ kind: 'allow_once', optionId: 'once', name: 'Once' }]
  await usingRouter({ steps: [{ type: 'permission', toolCall: { toolCallId: '1', name: 'mcp_hachimi_coord_list_workers' },
    options: offers, expect: { outcome: 'cancelled' } }] }, async (f) => {
    const channel = new ModelTierChannel(f.router)
    expect(await channel.infer('neon', 'forbidden permission', new AbortController().signal, microUsage)).toBeUndefined()
    expect(await f.wire()).toMatch(/direction":"in.*outcome.*cancelled/u)
    expect(f.budget.routerResidentBytes).toBe(0)
  })
})


it('drains the old PID before same-ID resume and isolates late text, usage, tools and permission', async () => {
  const states: string[] = []
  await usingRouter({ usage: true, resumeOffersNeon: true, steps: [], variants: [
    { startsWith: 'second', steps: [{ type: 'gate', name: 'resume-active' },
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'current reply' } } }] },
  ] }, async (f) => {
    const homeScope = randomUUID()
    const routerId = randomUUID()
    const account = randomUUID()
    const epoch = randomUUID()
    let setup: RouterSetup | undefined
    const observed: number[] = []
    function continuation(fence: number): RouterContinuation {
      const previous = fence === 1 ? undefined : setup
      return {
        scope: { format: 1, role: 'router', mode: 'coord', homeScope, routerId, account, epoch, fence,
          credential: 'anonymous', cwd: f.cwd, sessionId: previous?.sessionId },
        expected: previous,
        verifyIdentity: () => Promise.resolve(true),
        beforePrompt(value) { setup = value },
        observeContext(tokens) { observed.push(tokens) },
        captured() {},
        settled(stored, drained) { states.push(stored && drained ? 'stored' : 'invalid') },
      }
    }
    expect((await f.run('seed', undefined, undefined, undefined, continuation(1))).status).toBe('completed')
    const seed = setup!
    const firstWire = JSON.parse((await f.wire()).trim().split('\n')[0]!) as { pid: number }
    expect(() => process.kill(firstWire.pid, 0)).toThrow()
    const current = f.run('second', undefined, undefined, undefined, continuation(2))
    await expect.poll(() => readFile(join(f.dir, 'resume-active.reached'), 'utf8').catch(() => undefined), poll).toBe('')
    const update = (payload: object) => ({
      jsonrpc: '2.0', method: 'session/update', params: { sessionId: seed.sessionId, update: payload },
    })
    f.staleFrames([
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old output' } }),
      update({ sessionUpdate: 'usage_update', used: 99, size: 100 }),
      update({ sessionUpdate: 'tool_call', toolCallId: randomUUID(), name: 'mcp_hachimi_coord_dispatch_worker' }),
      { jsonrpc: '2.0', id: 900, method: 'session/request_permission', params: {
        sessionId: seed.sessionId, toolCall: { name: 'mcp_hachimi_coord_dispatch_worker' }, options: [],
      } },
    ])
    await writeFile(join(f.dir, 'resume-active.release'), '')
    expect(await current).toEqual({ status: 'completed', seen: ['current reply'] })
    expect(setup).toMatchObject({ sessionId: seed.sessionId, model: 'gemini-4-hydrogen', thought: 'low' })
    expect(setup?.processId).not.toBe(seed.processId)
    expect(observed).toEqual([12, 12])
    expect(states).toEqual(['stored', 'stored'])
    expect(f.launches).toBe(2)
  }, { model: 'gemini-4-hydrogen', thought: 'low' })
})

it('stays available and queues foreground coord while a dying zero_tool process is still stopping', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-router-teardown-')))
  const cwd = await prepareRouterCwd(dir)
  const path = join(dir, 'fixture.json')
  await writeFile(path, JSON.stringify({ steps: [], variants: [
    { startsWith: 'slow-bg', steps: [{ type: 'gate', name: 'bg' }] },
  ] }))
  const coord = await createRouterCoordServer()
  const memory = { hostMemAvailable: gatewayReserveBytes + 2000, cgroupAvailable: Infinity }
  const budget = createMemoryBudget({ probe: () => memory, startupPeakBytes: 150, steadyBytes: 150, routerBytes: 20, maxPhysicalWorkerSlots: 2 })
  const stopping = Promise.withResolvers<void>()
  const releaseStop = Promise.withResolvers<void>()
  let launches = 0
  const router = new RouterAcpExecutor({
    cwd, port: coord.port, available: () => true,
    async launch() {
      const current = ++launches
      const transport = launchAcpProcess({
        executable: process.execPath, cwd, args: [fileURLToPath(fake), ...routerArgs],
        fakeAgy: { scenarioPath: path, dumpPath: join(dir, 'dump'), gateDir: dir },
      }, true)
      if (current > 1) return transport
      return {
        ...transport,
        async stop() {
          stopping.resolve()
          await releaseStop.promise
          await transport.stop()
        },
      }
    },
    async cleanup() {},
  }, budget.reserveRouterResident, { idleMs: 25 })
  const channel = new ModelTierChannel(router)
  try {
    const signal = new AbortController().signal
    expect(await channel.infer('hydrogen', 'warm', signal, microUsage)).toBe('')
    await stopping.promise
    // Idle stop has aborted proc.death while transport.closed has not resolved yet.
    expect(router.available()).toBe(true)
    expect(channel.available()).toBe(true)
    const round = coord.issue(worker as Parameters<typeof coord.issue>[0], signal, () => true, () => [], () => {})
    const fg = channel.execute({
      mode: 'coord', usage: { role: 'router', origin: 'router_coord' },
      blocks: [{ type: 'text', text: 'after idle teardown' }],
      coordination: round.server, signal, text: () => {},
    }, 'foreground')
    releaseStop.resolve()
    expect(await fg).toBe('completed')
    round.revoke()
    expect(launches).toBe(2)
  } finally {
    releaseStop.resolve()
    await Promise.all([channel.close(), coord.close()])
    await rm(dir, { recursive: true, force: true })
  }
})

it('reuses a single resident coord process across turns with 0 restarts, 1 session/new, and clears opened on exit', async () => {
  const f = await residentFixture({
    usage: true,
    steps: [{ type: 'coord_call', name: 'list_workers', callId: 'c1', input: {} }, { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } }],
  }, { model: 'gemini-4-neon', thought: 'medium' })
  try {
    const homeScope = randomUUID()
    const routerId = randomUUID()
    const account = randomUUID()
    const epoch = randomUUID()
    const setups: RouterSetup[] = []
    const toolCalls: string[] = []
    let fence = 0
    const nextContinuation = (): RouterContinuation => {
      const prev = setups.at(-1)
      return {
        scope: { format: 1, role: 'router', mode: 'coord', homeScope, routerId, account, epoch, fence: ++fence,
          credential: 'anonymous', cwd: f.cwd, sessionId: prev?.sessionId },
        expected: prev,
        verifyIdentity: () => Promise.resolve(true),
        beforePrompt: (s) => setups.push(s),
        observeContext() {},
        captured() {},
        settled(stored, drained) { expect(stored && drained).toBe(true) },
      }
    }

    for (let i = 0; i < 3; i++) {
      const res = await f.runTurn('turn ' + i, nextContinuation(), (call) => { toolCalls.push((call as { name: string }).name); return [] })
      expect(res).toEqual({ status: 'completed', seen: ['ok'] })
    }
    expect(f.coordLaunches).toBe(1)
    expect(setups).toHaveLength(3)
    expect(new Set(setups.map((s) => s.processId)).size).toBe(1)
    expect(new Set(setups.map((s) => s.sessionId)).size).toBe(1)
    expect(toolCalls).toEqual(['list_workers', 'list_workers', 'list_workers'])

    const inFrames = (await f.wireFrames()).filter((e) => e.direction === 'in').map((e) => e.frame.method)
    expect(inFrames.filter((m) => m === 'session/new')).toHaveLength(1)
    expect(inFrames.filter((m) => m === 'session/resume')).toHaveLength(0)
    expect(inFrames.filter((m) => m === 'session/prompt')).toHaveLength(3)

    // Retiring seals and clears opened; next turn launches once and resumes cleanly.
    await f.router.retire()
    expect(await f.cache.listStoreScopes()).toContain(homeScope)
    const afterRetire = await f.runTurn('turn after retire', nextContinuation(), (call) => { toolCalls.push((call as { name: string }).name); return [] })
    expect(afterRetire).toEqual({ status: 'completed', seen: ['ok'] })
    expect(f.coordLaunches).toBe(2)
    expect(setups[3]?.sessionId).toBe(setups[0]?.sessionId)
    expect(setups[3]?.processId).not.toBe(setups[0]?.processId)
  } finally { await f.close() }
})

it('skips idle /compact when context < threshold and seals for resume', async () => {
  const low = await residentFixture({
    usage: true,
    steps: [{ type: 'update', update: { sessionUpdate: 'usage_update', used: 40, size: 1000, usage: { inputTokens: 30, outputTokens: 10 } } }],
  }, { model: 'gemini-4-neon', thought: 'medium', idleMs: 60, compactThresholdTokens: 100 })
  try {
    const homeScope = randomUUID()
    const routerId = randomUUID()
    const account = randomUUID()
    const epoch = randomUUID()
    let setup: RouterSetup | undefined
    const makeCont = (fence: number): RouterContinuation => ({
      scope: { format: 1, role: 'router', mode: 'coord', homeScope, routerId, account, epoch, fence,
        credential: 'anonymous', cwd: low.cwd, sessionId: setup?.sessionId },
      expected: setup, verifyIdentity: () => Promise.resolve(true),
      beforePrompt: (s) => { setup = s }, observeContext() {}, captured() {}, settled() {},
    })
    expect((await low.runTurn('low tokens', makeCont(1))).status).toBe('completed')
    await expect.poll(() => low.budget.routerResidentBytes, poll).toBe(0)
    expect(low.usageRecords.some((r) => r.attempt.context.origin === 'router_compact')).toBe(false)
    expect(await low.cache.listStoreScopes()).toContain(homeScope)
    expect((await low.runTurn('resumed without compact', makeCont(2))).status).toBe('completed')
    expect(low.coordLaunches).toBe(2)
  } finally { await low.close() }
})

it('runs idle /compact when context >= threshold, records router_compact usage, and seals for resume', async () => {
  const high = await residentFixture({
    usage: true,
    steps: [{ type: 'update', update: { sessionUpdate: 'usage_update', used: 150, size: 1000, usage: { inputTokens: 140, outputTokens: 10 } } }],
  }, { model: 'gemini-4-neon', thought: 'medium', idleMs: 60, compactThresholdTokens: 100 })
  try {
    const homeScope = randomUUID()
    const routerId = randomUUID()
    const account = randomUUID()
    const epoch = randomUUID()
    let setup: RouterSetup | undefined
    const compacted: { contextTokens: number | null; modelCallMs: number }[] = []
    const makeCont = (fence: number): RouterContinuation => ({
      scope: { format: 1, role: 'router', mode: 'coord', homeScope, routerId, account, epoch, fence,
        credential: 'anonymous', cwd: high.cwd, sessionId: setup?.sessionId },
      expected: setup, verifyIdentity: () => Promise.resolve(true),
      beforePrompt: (s) => { setup = s }, observeContext() {}, captured() {}, settled() {},
      onCompacted: (info) => compacted.push(info),
    })
    expect((await high.runTurn('high tokens', makeCont(1))).status).toBe('completed')
    await expect.poll(() => high.budget.routerResidentBytes, poll).toBe(0)
    expect(compacted).toHaveLength(1)
    expect(compacted[0]?.contextTokens).toBe(5)
    expect(high.usageRecords.filter((r) => r.attempt.context.origin === 'router_compact')).toHaveLength(1)
    expect(await high.cache.listStoreScopes()).toContain(homeScope)
    expect((await high.runTurn('after compact', makeCont(2))).status).toBe('completed')
    expect(high.coordLaunches).toBe(2)
    const prompts = (await high.wireFrames()).filter((e) => e.direction === 'in' && e.frame.method === 'session/prompt')
    expect(prompts).toHaveLength(3)
    const resumeFrames = (await high.wireFrames()).filter((e) => e.direction === 'in' && e.frame.method === 'session/resume')
    expect(resumeFrames).toHaveLength(1)
  } finally { await high.close() }
})

it('waits for in-flight /compact without cancelling it when a user message arrives, and aborts /compact without sealing on invalidation', async () => {
  // Part 1: user message waits for /compact to finish, then resumes cleanly.
  const f1 = await residentFixture({
    usage: true,
    steps: [{ type: 'update', update: { sessionUpdate: 'usage_update', used: 200, size: 1000 } }],
    variants: [{ startsWith: '/compact', steps: [
      { type: 'gate', name: 'compact-hold' },
      { type: 'update', update: { sessionUpdate: 'usage_update', used: 10, size: 1000 } },
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Compacted.' } } },
    ] }],
  }, { model: 'gemini-4-neon', thought: 'medium', idleMs: 40, compactThresholdTokens: 100 })
  try {
    const homeScope = randomUUID()
    const routerId = randomUUID()
    const account = randomUUID()
    const epoch = randomUUID()
    let setup: RouterSetup | undefined
    const compacted: (number | null)[] = []
    const makeCont = (fence: number): RouterContinuation => ({
      scope: { format: 1, role: 'router', mode: 'coord', homeScope, routerId, account, epoch, fence,
        credential: 'anonymous', cwd: f1.cwd, sessionId: setup?.sessionId },
      expected: setup, verifyIdentity: () => Promise.resolve(true),
      beforePrompt: (s) => { setup = s }, observeContext() {}, captured() {}, settled() {},
      onCompacted: ({ contextTokens }) => compacted.push(contextTokens),
    })
    expect((await f1.runTurn('seed', makeCont(1))).status).toBe('completed')
    await expect.poll(() => readFile(join(f1.dir, 'compact-hold.reached'), 'utf8').catch(() => undefined), poll).toBe('')
    // New user message arrives mid-compaction: must wait without cancelling /compact.
    const nextTurn = f1.runTurn('next while compacting', makeCont(2))
    await writeFile(join(f1.dir, 'compact-hold.release'), '')
    expect((await nextTurn).status).toBe('completed')
    expect(compacted).toEqual([10])
    expect(f1.coordLaunches).toBe(2)
  } finally { await f1.close() }

  // Part 2: invalidation aborts /compact without sealing.
  const f2 = await residentFixture({
    usage: true,
    steps: [{ type: 'update', update: { sessionUpdate: 'usage_update', used: 200, size: 1000 } }],
    variants: [{ startsWith: '/compact', steps: [{ type: 'gate', name: 'compact-inv' }] }],
  }, { model: 'gemini-4-neon', thought: 'medium', idleMs: 40, compactThresholdTokens: 100 })
  try {
    const homeScope = randomUUID()
    const routerId = randomUUID()
    const account = randomUUID()
    const epoch = randomUUID()
    let setup: RouterSetup | undefined
    const makeCont = (fence: number): RouterContinuation => ({
      scope: { format: 1, role: 'router', mode: 'coord', homeScope, routerId, account, epoch, fence,
        credential: 'anonymous', cwd: f2.cwd, sessionId: setup?.sessionId },
      expected: setup, verifyIdentity: () => Promise.resolve(true),
      beforePrompt: (s) => { setup = s }, observeContext() {}, captured() {}, settled() {},
    })
    expect((await f2.runTurn('seed', makeCont(1))).status).toBe('completed')
    await expect.poll(() => readFile(join(f2.dir, 'compact-inv.reached'), 'utf8').catch(() => undefined), poll).toBe('')
    await f2.router.invalidate(homeScope)
    expect(f2.budget.routerResidentBytes).toBe(0)
    expect(await f2.cache.listStoreScopes()).not.toContain(homeScope)
  } finally { await f2.close() }
})

it('runs separate micro executor concurrently with resident Router without restarting or evicting coord', async () => {
  const f = await residentFixture({
    steps: [],
    variants: [{ channel: 'intent', steps: [
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '```json\n{"intent":"none"}\n```' } } },
    ] }],
  }, { model: 'gemini-4-neon', thought: 'medium' })
  try {
    const homeScope = randomUUID()
    const routerId = randomUUID()
    const account = randomUUID()
    const epoch = randomUUID()
    const setups: RouterSetup[] = []
    let fence = 0
    const makeCont = (): RouterContinuation => {
      const prev = setups.at(-1)
      return {
        scope: { format: 1, role: 'router', mode: 'coord', homeScope, routerId, account, epoch, fence: ++fence,
          credential: 'anonymous', cwd: f.cwd, sessionId: prev?.sessionId },
        expected: prev, verifyIdentity: () => Promise.resolve(true),
        beforePrompt: (s) => setups.push(s), observeContext() {}, captured() {}, settled() {},
      }
    }
    expect((await f.runTurn('coord 1', makeCont())).status).toBe('completed')
    expect(f.coordLaunches).toBe(1)
    expect(f.budget.routerResidentBytes).toBe(20)

    const verdict = await verifyRouterIntent({
      version: 1, sourceMessageId: 'u1', replyToMessageId: null,
      originUserText: 'hello world', activeWorkers: [{ turnId: 'w1', generation: 1, originUserText: 'work' }], referencedWorker: null,
    }, new AbortController().signal, modelIntentVerifier(f.microChannel), microUsage)
    expect(verdict).toEqual({ outcome: 'unrelated' })
    expect(f.microLaunches).toBe(1)
    expect(f.coordLaunches).toBe(1)
    expect(f.budget.routerResidentBytes).toBe(40)

    expect((await f.runTurn('coord 2', makeCont())).status).toBe('completed')
    expect(f.coordLaunches).toBe(1)
    expect(setups[1]?.processId).toBe(setups[0]?.processId)
  } finally { await f.close() }
})

it('P0-3: skips or aborts idle /compact without sealing when verifyCompact or watchCompact invalidates privacy/binding', async () => {
  // Case A: verifyCompact returns false at idle timeout -> no /compact, binding invalidated, not sealed.
  const f1 = await residentFixture({
    usage: true,
    steps: [{ type: 'update', update: { sessionUpdate: 'usage_update', used: 200, size: 1000 } }],
    variants: [{ startsWith: '/compact', steps: [{ type: 'effect', name: 'should-not-compact' }] }],
  }, { model: 'gemini-4-neon', thought: 'medium', idleMs: 60, compactThresholdTokens: 100 })
  try {
    const homeScope = randomUUID()
    const routerId = randomUUID()
    const invalidated: string[] = []
    let setup: RouterSetup | undefined
    const cont: RouterContinuation = {
      scope: { format: 1, role: 'router', mode: 'coord', homeScope, routerId, account: randomUUID(), epoch: randomUUID(), fence: 1,
        credential: 'anonymous', cwd: f1.cwd },
      verifyIdentity: () => Promise.resolve(true),
      beforePrompt: (s) => { setup = s }, observeContext() {}, captured() {}, settled() {},
      verifyCompact: () => Promise.resolve(false),
      invalidateBinding: (reason) => invalidated.push(reason),
    }
    expect((await f1.runTurn('turn before privacy change', cont)).status).toBe('completed')
    expect(setup).toBeDefined()
    await expect.poll(() => f1.budget.routerResidentBytes, poll).toBe(0)
    expect(invalidated).toEqual(['router_privacy_changed'])
    expect(f1.usageRecords.some((r) => r.attempt.context.origin === 'router_compact')).toBe(false)
    expect(await f1.cache.listStoreScopes()).not.toContain(homeScope)
    expect((await f1.wireFrames()).some((e) => e.direction === 'in' && e.frame.method === 'session/prompt'
      && JSON.stringify(e.frame.params).includes('/compact'))).toBe(false)
  } finally { await f1.close() }

  // Case B: watchCompact triggers mid-/compact -> aborts /compact without sealing and invalidates binding.
  const f2 = await residentFixture({
    usage: true,
    steps: [{ type: 'update', update: { sessionUpdate: 'usage_update', used: 200, size: 1000 } }],
    variants: [{ startsWith: '/compact', steps: [
      { type: 'gate', name: 'compact-watch-hold' },
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Compacted.' } } },
    ] }],
  }, { model: 'gemini-4-neon', thought: 'medium', idleMs: 40, compactThresholdTokens: 100 })
  try {
    const homeScope = randomUUID()
    const routerId = randomUUID()
    const invalidated: string[] = []
    let triggerInvalid!: () => void
    const cont: RouterContinuation = {
      scope: { format: 1, role: 'router', mode: 'coord', homeScope, routerId, account: randomUUID(), epoch: randomUUID(), fence: 1,
        credential: 'anonymous', cwd: f2.cwd },
      verifyIdentity: () => Promise.resolve(true),
      beforePrompt() {}, observeContext() {}, captured() {}, settled() {},
      verifyCompact: () => Promise.resolve(true),
      watchCompact: (invalidate) => { triggerInvalid = invalidate; return () => {} },
      invalidateBinding: (reason) => invalidated.push(reason),
    }
    expect((await f2.runTurn('turn before mid-compact expiry', cont)).status).toBe('completed')
    await expect.poll(() => readFile(join(f2.dir, 'compact-watch-hold.reached'), 'utf8').catch(() => undefined), poll).toBe('')
    triggerInvalid()
    await expect.poll(() => f2.budget.routerResidentBytes, poll).toBe(0)
    expect(invalidated).toEqual(['router_privacy_changed'])
    expect(await f2.cache.listStoreScopes()).not.toContain(homeScope)
  } finally { await f2.close() }
})

it('P0-5: runs stateless handback fallback with its issued coordination grant after a resident coord turn', async () => {
  const f = await residentFixture({
    usage: true,
    steps: [{ type: 'coord_call', name: 'list_workers', callId: 'c1', input: {} },
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } }],
  }, { model: 'gemini-4-neon', thought: 'medium' })
  try {
    const homeScope = randomUUID()
    const routerId = randomUUID()
    const cont: RouterContinuation = {
      scope: { format: 1, role: 'router', mode: 'coord', homeScope, routerId, account: randomUUID(), epoch: randomUUID(), fence: 1,
        credential: 'anonymous', cwd: f.cwd },
      verifyIdentity: () => Promise.resolve(true),
      beforePrompt() {}, observeContext() {}, captured() {}, settled() {},
    }
    const residentTools: string[] = []
    expect(await f.runTurn('resident turn', cont, (call) => { residentTools.push((call as { name: string }).name); return [] }))
      .toEqual({ status: 'completed', seen: ['ok'] })
    expect(residentTools).toEqual(['list_workers'])

    // Now run a stateless coord turn using one-shot coord.issue() without turnLease.
    const release = f.budget.reserveRouter()!
    const statelessSignal = new AbortController().signal
    const statelessTools: string[] = []
    const statelessTurn = {
      id: randomUUID(), sessionId: routerId, userMessageId: randomUUID(),
      source: 'router', title: 'Router', executionStatus: 'running', generation: 1,
      inputWatermarkSeq: 1, memoryRevision: 1, runEpoch: randomUUID(), startedAtMs: Date.now(),
      parentTurnId: null, dispatchKey: null, endedAtMs: null, reason: null, hasPendingApproval: false,
    } satisfies TurnV2
    const grant = f.coord.issue(statelessTurn, statelessSignal, () => true, (call) => {
      statelessTools.push((call as { name: string }).name)
      return []
    }, () => {})
    const seen: string[] = []
    try {
      const status = await f.router.execute({
        mode: 'coord',
        usage: { role: 'router', origin: 'router_coord', productSessionId: routerId, turnId: statelessTurn.id, turnGeneration: 1 },
        blocks: [{ type: 'text', text: 'stateless handback turn' }],
        coordination: grant.server,
        signal: statelessSignal,
        text: (delta) => seen.push(delta),
      })
      expect(status).toBe('completed')
      expect(seen).toEqual(['ok'])
      expect(statelessTools).toEqual(['list_workers'])
      expect(f.coordLaunches).toBe(2)
    } finally {
      grant.revoke()
      release()
    }
  } finally { await f.close() }
})

it('P1-1: releases memory reservation cleanly when boundary.launch fails on a cold coord start', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-p11-test-')))
  const cwd = await prepareRouterCwd(dir)
  const path = join(dir, 'fixture.json')
  await writeFile(path, JSON.stringify({ usage: true, steps: [] }))
  const coord = await createRouterCoordServer()
  const budget = createMemoryBudget({ probe: () => ({ hostMemAvailable: gatewayReserveBytes + 2000, cgroupAvailable: Infinity }),
    startupPeakBytes: 150, steadyBytes: 150, routerBytes: 20, maxPhysicalWorkerSlots: 2 })
  let failNext = true
  const router = new RouterAcpExecutor({
    cwd, port: coord.port, available: () => true,
    async launch() {
      if (failNext) {
        failNext = false
        throw new Error('launch_boom')
      }
      return launchAcpProcess({
        executable: process.execPath, cwd, args: [fileURLToPath(fake), ...routerArgs],
        fakeAgy: { scenarioPath: path, dumpPath: join(dir, 'dump'), gateDir: dir },
      }, true)
    },
    async cleanup() {},
  }, budget.reserveRouterResident, { coord })
  try {
    const turn = {
      id: randomUUID(), sessionId: randomUUID(), userMessageId: randomUUID(),
      source: 'router', title: 'Router', executionStatus: 'running', generation: 1,
      inputWatermarkSeq: 1, memoryRevision: 1, runEpoch: randomUUID(), startedAtMs: Date.now(),
      parentTurnId: null, dispatchKey: null, endedAtMs: null, reason: null, hasPendingApproval: false,
    } satisfies TurnV2
    const release1 = budget.reserveRouter()!
    const status1 = await router.execute({
      mode: 'coord',
      usage: { role: 'router', origin: 'router_coord', productSessionId: turn.sessionId, turnId: turn.id, turnGeneration: 1 },
      blocks: [{ type: 'text', text: 'first fails' }],
      turnLease: { task: turn, live: () => true, tool: () => [] },
      signal: new AbortController().signal,
      text() {},
    })
    release1()
    expect(status1).toBe('failed')
    expect(budget.routerResidentBytes).toBe(0)

    const release2 = budget.reserveRouter()!
    const status2 = await router.execute({
      mode: 'coord',
      usage: { role: 'router', origin: 'router_coord', productSessionId: turn.sessionId, turnId: turn.id, turnGeneration: 1 },
      blocks: [{ type: 'text', text: 'second succeeds' }],
      turnLease: { task: turn, live: () => true, tool: () => [] },
      signal: new AbortController().signal,
      text() {},
    })
    release2()
    expect(status2).toBe('completed')
    expect(budget.routerResidentBytes).toBe(20)
  } finally {
    await Promise.all([router.close(), coord.close()])
    await rm(dir, { recursive: true, force: true })
  }
})

it('R1-0A: enforces fail-closed local missing-home, bounded read_file sub-classifications, and escaping symlink rejection', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-r10a-diag-')))
  try {
    const home = join(dir, 'router-home')
    const mcpDir = join(home, '.gemini/antigravity-cli/mcp/hachimi_coord')
    const outsideSecret = join(dir, 'outside-secret.txt')
    await mkdir(mcpDir, { recursive: true, mode: 0o700 })
    await writeFile(outsideSecret, 'top-secret', { mode: 0o600 })

    const instructionsPath = join(mcpDir, 'instructions.md')
    // Valid lexical path under existing local home before file materializes.
    expect(isAllowedRouterWireTool('read_file', { Path: instructionsPath }, home)).toBe(true)
    expect(diagnoseRouterWireToolRejection('read_file', { Path: instructionsPath }, home)).toBeUndefined()

    // Disallowed filename inside hachimi_coord directory -> schema_filename_disallowed.
    expect(diagnoseRouterWireToolRejection('read_file', { Path: join(mcpDir, 'metadata.json') }, home)).toBe('schema_filename_disallowed')
    expect(diagnoseRouterWireToolRejection('read_file', { Path: join(mcpDir, 'sub/instructions.md') }, home)).toBe('schema_filename_disallowed')

    // Valid schema path with mismatched home prefix -> schema_prefix_mismatch.
    const symlinkBase = join(dir, 'var-alias')
    await symlink(dir, symlinkBase)
    const aliasedPath = join(symlinkBase, 'router-home/.gemini/antigravity-cli/mcp/hachimi_coord/instructions.md')
    expect(isAllowedRouterWireTool('read_file', { Path: aliasedPath }, home)).toBe(false)
    expect(diagnoseRouterWireToolRejection('read_file', { Path: aliasedPath }, home)).toBe('schema_prefix_mismatch')

    // Non-schema paths (foreign server, arbitrary file, missing Path) -> non_schema_path.
    expect(diagnoseRouterWireToolRejection('read_file', { Path: join(home, '.gemini/antigravity-cli/mcp/hachimi_workbench/instructions.md') }, home)).toBe('non_schema_path')
    expect(diagnoseRouterWireToolRejection('read_file', { Path: outsideSecret }, home)).toBe('non_schema_path')
    expect(diagnoseRouterWireToolRejection('read_file', {}, home)).toBe('non_schema_path')

    // Escaping symlink target & escaping directory symlink -> schema_fs_containment.
    await symlink(outsideSecret, instructionsPath)
    expect(isAllowedRouterWireTool('read_file', { Path: instructionsPath }, home)).toBe(false)
    expect(diagnoseRouterWireToolRejection('read_file', { Path: instructionsPath }, home)).toBe('schema_fs_containment')

    const escapedDir = join(home, '.gemini/antigravity-cli/mcp/hachimi_coord_1234abcd')
    await symlink(dir, escapedDir)
    expect(isAllowedRouterWireTool('read_file', { Path: join(escapedDir, 'instructions.md') }, home)).toBe(false)
    expect(diagnoseRouterWireToolRejection('read_file', { Path: join(escapedDir, 'instructions.md') }, home)).toBe('schema_fs_containment')

    // Verify routerRoundWire surfaces escaping symlink as bounded schema_fs_containment without leaking paths.
    const recorded: RouterToolRejection[] = []
    const { output } = routerRoundWire({
      cwd: '/tmp/router-empty',
      port: 18791,
      systemPromptAppend: 'prompt',
      routerHome: home,
      onToolRejection: (rejection) => recorded.push(rejection),
      sessions: new Set(),
      round: () => ({ mode: 'coord', session: 's1', tools: new Set() }),
      deny() {},
    })
    const sink = new PassThrough()
    sink.resume()
    const failed = Promise.withResolvers<Error>()
    output.on('error', (err) => failed.resolve(err))
    output.pipe(sink)
    output.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 'esc-1', name: 'read_file', rawInput: { Path: instructionsPath } } },
    }) + '\n')
    const wireErr = await failed.promise
    expect(recorded).toEqual([{
      reason: 'disallowed_tool',
      detailCode: 'schema_fs_containment',
      frameType: 'tool_call',
      toolName: 'read_file',
    }])
    const wireDiag = classifyRouterAcpError(wireErr, { phase: 'wire', tier: 'neon' })
    expect(wireDiag).toMatchObject({
      code: 'acp_protocol_error',
      detail: 'router_tool_forbidden:disallowed_tool:tool_call:read_file:schema_fs_containment',
      rejectionReason: 'disallowed_tool',
      rejectionDetail: 'schema_fs_containment',
      rejectedToolName: 'read_file',
    })
    expect(JSON.stringify(wireDiag)).not.toContain(dir)
    expect(JSON.stringify(wireDiag)).not.toContain('outside-secret.txt')

    // Removing local home fails closed unless remoteHome: true is explicitly specified.
    await rm(home, { recursive: true, force: true })
    expect(isAllowedRouterWireTool('read_file', { Path: instructionsPath }, home)).toBe(false)
    expect(diagnoseRouterWireToolRejection('read_file', { Path: instructionsPath }, home)).toBe('schema_fs_containment')
    expect(isAllowedRouterWireTool('read_file', { Path: instructionsPath }, home, { remoteHome: true })).toBe(true)
    expect(diagnoseRouterWireToolRejection('read_file', { Path: instructionsPath }, home, { remoteHome: true })).toBeUndefined()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it.skipIf(process.platform !== 'darwin')('R1-0A: canonicalizes macOS symlinked router home once at launch and makes cleanup idempotent after removal', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-r10a-mac-')))
  const sourceHome = join(dir, 'source-home')
  const cli = agyCliDir(sourceHome)
  await mkdir(cli, { recursive: true })
  await writeFile(join(cli, routerTokenName), 'synthetic-oauth-state', { mode: 0o600 })
  try {
    const profile = await macRouterProfile({
      executable: process.execPath,
      dataDir: dir,
      sourceHome,
      port: 18791,
      proxyKey: 'fixture',
    })
    try {
      // 1. Symlinked ancestor simulating macOS /var -> /private/var
      const realHomeA = join(dir, 'real-home-a')
      await mkdir(realHomeA, { mode: 0o700 })
      const varAlias = join(dir, 'var-alias')
      await symlink(dir, varAlias)
      const symlinkedHomeA = join(varAlias, 'real-home-a')

      const launchA = await profile.prepare(symlinkedHomeA, 'coord')
      expect(launchA.home).toBe(realHomeA)
      expect(launchA.seatbeltProfile).toBe(join(realHomeA, 'router.sb'))
      expect(await readFile(launchA.seatbeltProfile!, 'utf8')).toContain(`(subpath ${JSON.stringify(realHomeA)})`)
      expect(profile.available()).toBe(true)

      // Wire validation with canonical launch.home succeeds for canonical instructions.md and rejects non-canonical alias.
      const canonicalInstructions = join(realHomeA, '.gemini/antigravity-cli/mcp/hachimi_coord/instructions.md')
      const aliasedInstructions = join(symlinkedHomeA, '.gemini/antigravity-cli/mcp/hachimi_coord/instructions.md')
      expect(isAllowedRouterWireTool('read_file', { Path: canonicalInstructions }, launchA.home)).toBe(true)
      expect(isAllowedRouterWireTool('read_file', { Path: aliasedInstructions }, launchA.home)).toBe(false)
      expect(diagnoseRouterWireToolRejection('read_file', { Path: aliasedInstructions }, launchA.home)).toBe('schema_prefix_mismatch')

      // Remove BOTH the real home and symlink alias BEFORE cleanup, then call cleanup twice (simulating localRouterTransport seal + catch finally).
      await rm(realHomeA, { recursive: true, force: true })
      await rm(varAlias, { force: true })
      await expect(profile.cleanup(symlinkedHomeA)).resolves.toBeUndefined()
      await expect(profile.cleanup(symlinkedHomeA)).resolves.toBeUndefined()
      await expect(profile.cleanup(realHomeA)).resolves.toBeUndefined()
      // Active home entry was cleanly removed via stored canonical alias, so profile remains available!
      expect(profile.available()).toBe(true)

      // 2. Direct symlink home itself (directLink -> realHomeB) also canonicalizes & cleans up idempotently after removal.
      const realHomeB = join(dir, 'real-home-b')
      await mkdir(realHomeB, { mode: 0o700 })
      const directLink = join(dir, 'direct-home-link')
      await symlink(realHomeB, directLink)
      const launchB = await profile.prepare(directLink, 'zero_tool')
      expect(launchB.home).toBe(realHomeB)
      expect(profile.available()).toBe(true)
      await rm(directLink, { force: true })
      await rm(realHomeB, { recursive: true, force: true })
      await expect(profile.cleanup(directLink)).resolves.toBeUndefined()
      await expect(profile.cleanup(directLink)).resolves.toBeUndefined()
      expect(profile.available()).toBe(true)
    } finally {
      await profile.cleanup()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('R0-1: enforces identical hachimi_coord/instructions.md allowlist and home containment across scoped-router and hachimi-router-gate', async () => {
  const activeHome = '/Users/user'
  const gatePath = fileURLToPath(new URL('../../../deploy/hachimi-router-gate.mjs', import.meta.url))
  const runRouterGate = async (toolCall: object, home?: string) => {
    const child = launchAcpProcess({
      executable: process.execPath,
      args: [gatePath],
      cwd: process.cwd(),
      environment: home === undefined ? {} : { HOME: home },
    }, true)
    let stdout = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
    child.stdin.end(JSON.stringify({ hookEventName: 'PreToolUse', toolCall }))
    try {
      expect((await child.closed).code).toBe(0)
      return JSON.parse(stdout) as { decision: string; reason?: string }
    } finally {
      await child.stop()
    }
  }

  const positivePaths = [
    `${activeHome}/.gemini/antigravity-cli/mcp/hachimi_coord/instructions.md`,
    `${activeHome}/.gemini/antigravity-cli/mcp/hachimi_coord_1234abcd/instructions.md`,
    `${activeHome}/.gemini/antigravity-cli/mcp/hachimi_coord/dispatch_worker.json`,
    `${activeHome}/.gemini/antigravity-cli/mcp/hachimi_coord_1234abcd/recall_context.json`,
  ]
  const negativeCases: { label: string; path: string; home?: string }[] = [
    { label: 'foreign home', path: '/Users/bob/.gemini/antigravity-cli/mcp/hachimi_coord/instructions.md', home: activeHome },
    { label: 'prefix-collision home', path: '/Users/username/.gemini/antigravity-cli/mcp/hachimi_coord/instructions.md', home: activeHome },
    { label: 'nested home subdir', path: `${activeHome}/nested/.gemini/antigravity-cli/mcp/hachimi_coord/instructions.md`, home: activeHome },
    { label: 'traversal before .gemini', path: `${activeHome}/a/../.gemini/antigravity-cli/mcp/hachimi_coord/instructions.md`, home: activeHome },
    { label: 'traversal inside mcp dir', path: `${activeHome}/.gemini/antigravity-cli/mcp/hachimi_coord/../hachimi_coord/instructions.md`, home: activeHome },
    { label: 'null byte suffix', path: `${activeHome}/.gemini/antigravity-cli/mcp/hachimi_coord/instructions.md\0`, home: activeHome },
    { label: 'unrelated markdown', path: `${activeHome}/.gemini/antigravity-cli/mcp/hachimi_coord/README.md`, home: activeHome },
    { label: 'instructions prefix spoofing', path: `${activeHome}/.gemini/antigravity-cli/mcp/hachimi_coord/instructions.md.bak`, home: activeHome },
    { label: 'nested subdir instructions', path: `${activeHome}/.gemini/antigravity-cli/mcp/hachimi_coord/sub/instructions.md`, home: activeHome },
    { label: 'short hex suffix', path: `${activeHome}/.gemini/antigravity-cli/mcp/hachimi_coord_1234/instructions.md`, home: activeHome },
    { label: 'long hex suffix', path: `${activeHome}/.gemini/antigravity-cli/mcp/hachimi_coord_1234abcd9/instructions.md`, home: activeHome },
    { label: 'non-hex suffix', path: `${activeHome}/.gemini/antigravity-cli/mcp/hachimi_coord_1234abcg/instructions.md`, home: activeHome },
    { label: 'uppercase hex suffix', path: `${activeHome}/.gemini/antigravity-cli/mcp/hachimi_coord_1234ABCD/instructions.md`, home: activeHome },
    { label: 'empty suffix underscore', path: `${activeHome}/.gemini/antigravity-cli/mcp/hachimi_coord_/instructions.md`, home: activeHome },
    { label: 'foreign mcp server', path: `${activeHome}/.gemini/antigravity-cli/mcp/hachimi_workbench/instructions.md`, home: activeHome },
    { label: 'root without home segment', path: '/.gemini/antigravity-cli/mcp/hachimi_coord/instructions.md' },
    { label: 'relative path', path: '.gemini/antigravity-cli/mcp/hachimi_coord/instructions.md' },
  ]

  for (const target of positivePaths) {
    expect(isAllowedRouterSchemaRead('read_file', { Path: target }), target).toBe(true)
    // Local missing-home validation fails closed by default; remote/synthetic homes must opt in explicitly.
    expect(isAllowedRouterSchemaRead('read_file', { Path: target }, activeHome), target).toBe(false)
    expect(diagnoseRouterWireToolRejection('read_file', { Path: target }, activeHome), target).toBe('schema_fs_containment')
    expect(isAllowedRouterSchemaRead('read_file', { Path: target }, activeHome, { remoteHome: true }), target).toBe(true)
    expect(isAllowedRouterWireTool('read_file', { Path: target }, activeHome, { remoteHome: true }), target).toBe(true)
    expect(isAllowedRouterCoordCall('read_file', { Path: target }), target).toBe(false)
    expect(await runRouterGate({ name: 'read_file', args: { Path: target } }), target).toEqual({ decision: 'allow' })
    expect(await runRouterGate({ name: 'read_file', args: { Path: target } }, activeHome), target).toEqual({ decision: 'allow' })
  }

  for (const entry of negativeCases) {
    expect(isAllowedRouterSchemaRead('read_file', { Path: entry.path }, entry.home), entry.label).toBe(false)
    expect(isAllowedRouterWireTool('read_file', { Path: entry.path }, entry.home), entry.label).toBe(false)
    expect(await runRouterGate({ name: 'read_file', args: { Path: entry.path } }, entry.home), entry.label).toEqual({
      decision: 'deny',
      reason: 'Tool disabled in Hachimi Router; use hachimi_coord tools or reply directly.',
    })
  }

  // Real filesystem symlink containment checks (and macOS Seatbelt sandbox verification).
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-r01-symlink-')))
  try {
    const home = join(dir, 'router-home')
    const mcpDir = join(home, '.gemini/antigravity-cli/mcp/hachimi_coord')
    const externalSecret = join(dir, 'outside-secret.txt')
    const tokenFile = join(home, '.gemini/antigravity-cli/antigravity-oauth-token')
    const [, cwd] = await Promise.all([
      mkdir(mcpDir, { recursive: true, mode: 0o700 }),
      prepareRouterCwd(dir),
    ])
    await Promise.all([
      writeFile(externalSecret, 'external-secret', { mode: 0o600 }),
      writeFile(tokenFile, 'token-secret', { mode: 0o600 }),
    ])

    const instructionsPath = join(mcpDir, 'instructions.md')
    await writeFile(instructionsPath, '# hachimi_coord instructions\n', { mode: 0o600 })
    expect(isAllowedRouterWireTool('read_file', { Path: instructionsPath }, home)).toBe(true)

    await rm(instructionsPath)
    await symlink(externalSecret, instructionsPath)
    expect(isAllowedRouterWireTool('read_file', { Path: instructionsPath }, home)).toBe(false)

    if (process.platform === 'darwin') {
      const policyPath = join(dir, 'router.sb')
      const node = realpathSync(process.execPath)
      await writeFile(policyPath, routerSeatbeltProfile(node, cwd, home, 18791), { mode: 0o400 })
      const readUnderSeatbelt = async (target: string) => {
        const child = launchAcpProcess({
          executable: node,
          cwd,
          home,
          seatbeltProfile: policyPath,
          args: ['--input-type=module', '-e', "import { readFileSync } from 'node:fs'; readFileSync(process.argv[1], 'utf8')", target],
        }, true)
        try { return (await child.closed).code }
        finally { await child.stop() }
      }
      expect(await readUnderSeatbelt(instructionsPath)).not.toBe(0)
    }

    await rm(instructionsPath)
    await symlink(tokenFile, instructionsPath)
    expect(isAllowedRouterWireTool('read_file', { Path: instructionsPath }, home)).toBe(false)

    await rm(instructionsPath)
    await symlink(join(dir, 'missing-target'), instructionsPath)
    expect(isAllowedRouterWireTool('read_file', { Path: instructionsPath }, home)).toBe(false)

    const escapedDir = join(home, '.gemini/antigravity-cli/mcp/hachimi_coord_1234abcd')
    await symlink(dir, escapedDir)
    expect(isAllowedRouterWireTool('read_file', { Path: join(escapedDir, 'instructions.md') }, home)).toBe(false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  // Strictly preserve read_file permission rejection and zero_tool rejection even for valid instructions.md.
  const validInstructions = `${activeHome}/.gemini/antigravity-cli/mcp/hachimi_coord/instructions.md`
  const options = [{ kind: 'allow_once', optionId: 'once', name: 'Once' }]
  await usingRouter({
    steps: [],
    variants: [
      {
        startsWith: 'perm-instructions',
        steps: [{ type: 'permission', toolCall: { toolCallId: 'p1', name: 'read_file', args: { Path: validInstructions } }, options, expect: { outcome: 'cancelled' } }],
      },
      {
        startsWith: 'zero-tool-instructions',
        steps: [{ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'z1', name: 'read_file', rawInput: { Path: validInstructions } } }],
      },
    ],
  }, async (f) => {
    const permViolations: string[] = []
    expect((await f.run('perm-instructions', undefined, undefined, (reason) => permViolations.push(reason))).status).toBe('cancelled')
    expect(permViolations).toEqual(['router_permission_forbidden'])

    const zeroViolations: string[] = []
    const zeroStatus = await f.router.execute({
      mode: 'zero_tool',
      usage: microUsage,
      tier: 'hydrogen',
      blocks: [{ type: 'text', text: 'zero-tool-instructions' }],
      signal: new AbortController().signal,
      text() {},
      onPolicyViolation: (reason) => zeroViolations.push(reason),
    })
    expect(zeroStatus).toBe('cancelled')
    expect(zeroViolations).toEqual(['router_zero_tool_update_forbidden'])
    expect(f.budget.routerResidentBytes).toBe(0)
  })
}, 20_000)

it('R0-1: executes agy 1.5.30 fake-agy mcp_schema_read end-to-end with routerHome containment and hachimi-router-gate', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-r01-e2e-')))
  const cwd = await prepareRouterCwd(dir)
  const scenarioPath = join(dir, 'fixture.json')
  const dumpPath = join(dir, 'dump')
  const coord = await createRouterCoordServer()
  const cache = createSessionCache(await prepareSessionCacheRoot(dir, 'router'))
  const budget = createMemoryBudget({
    probe: () => ({ hostMemAvailable: gatewayReserveBytes + 2000, cgroupAvailable: Infinity }),
    startupPeakBytes: 150, steadyBytes: 150, routerBytes: 20, maxPhysicalWorkerSlots: 2,
  })
  const foreignPath = '/Users/bob/.gemini/antigravity-cli/mcp/hachimi_coord/instructions.md'
  await writeFile(scenarioPath, JSON.stringify({
    version: '1.5.30',
    steps: [],
    variants: [
      {
        startsWith: 'plain-instructions',
        steps: [
          { type: 'mcp_schema_read', server: 'hachimi_coord', file: 'instructions.md', expectAllowed: true },
          { type: 'mcp_schema_read', server: 'hachimi_coord', file: 'list_workers.json', expectAllowed: true, reply: 'plain-ok' },
        ],
      },
      {
        startsWith: 'foreign-home',
        steps: [
          { type: 'mcp_schema_read', server: 'hachimi_coord', file: 'instructions.md', path: foreignPath, expectAllowed: false },
        ],
      },
    ],
  }))
  const router = new RouterAcpExecutor({
    cwd,
    port: coord.port,
    available: () => true,
    launch: localRouterTransport({
      cache,
      fake: true,
      register() {},
      unregister() {},
      async prepare(home, mode) {
        const agents = join(home, '.gemini/config/agents')
        await mkdir(agents, { recursive: true, mode: 0o700 })
        await Promise.all([
          writeFile(join(agents, routerAgentName + '.md'), routerAgentDefinition(), { mode: 0o600 }),
          writeFile(join(agents, zeroToolAgentName + '.md'), zeroToolAgentProfile(), { mode: 0o600 }),
          writeFile(join(agents, '../hooks.json'), routerHooksConfig(process.execPath, routerGatePath()), { mode: 0o600 }),
        ])
        return {
          executable: process.execPath,
          cwd,
          home,
          args: [fileURLToPath(fake), ...routerArgs, ...(mode === 'zero_tool' ? zeroToolAgentArgs : routerAgentArgs)],
          fakeAgy: { scenarioPath, dumpPath, gateDir: dir },
        }
      },
    }),
    async cleanup() {},
  }, budget.reserveRouterResident)

  try {
    const runCoord = async (prompt: string) => {
      const release = budget.reserveRouter()!
      const signal = new AbortController().signal
      const grant = coord.issue(worker as Parameters<typeof coord.issue>[0], signal, () => true, () => [], () => {})
      const seen: string[] = []
      const violations: string[] = []
      const diagnostics: ModelTierDiagnostic[] = []
      try {
        const status = await router.execute({
          mode: 'coord',
          usage: { role: 'router', origin: 'router_coord' },
          blocks: [{ type: 'text', text: prompt }],
          coordination: grant.server,
          signal,
          text: (delta) => seen.push(delta),
          onPolicyViolation: (reason) => violations.push(reason),
          onDiagnostic: (diag) => diagnostics.push(diag),
        })
        return { status, seen, violations, diagnostics }
      } finally {
        grant.revoke()
        release()
      }
    }

    expect(await runCoord('plain-instructions')).toMatchObject({ status: 'completed', seen: ['plain-ok'], violations: [] })

    // Hashed hachimi_coord_<8hex> directory also succeeds end-to-end.
    await writeFile(scenarioPath, JSON.stringify({
      version: '1.5.30',
      mcpNameSuffix: true,
      steps: [{ type: 'mcp_schema_read', server: 'hachimi_coord', file: 'instructions.md', expectAllowed: true, reply: 'hashed-ok' }],
    }))
    await router.retire()
    expect(await runCoord('hashed-instructions')).toMatchObject({ status: 'completed', seen: ['hashed-ok'], violations: [] })

    // Foreign home path is denied by hook AND rejected in-process by routerRoundWire with sanitized diagnostics.
    await writeFile(scenarioPath, JSON.stringify({
      version: '1.5.30',
      steps: [{ type: 'mcp_schema_read', server: 'hachimi_coord', file: 'instructions.md', path: foreignPath, expectAllowed: false }],
    }))
    await router.retire()
    const rejected = await runCoord('foreign-home')
    expect(rejected.status).toBe('cancelled')
    expect(rejected.violations).toEqual(['router_tool_forbidden'])
    const diag = rejected.diagnostics.at(-1)
    expect(diag).toMatchObject({
      code: 'acp_protocol_error',
      rejectionReason: 'disallowed_tool',
      rejectionDetail: 'schema_prefix_mismatch',
      rejectedFrameType: 'tool_call',
      rejectedToolName: 'read_file',
    })
    expect(diag?.detail).toBe('router_tool_forbidden:disallowed_tool:tool_call:read_file:schema_prefix_mismatch')
    expect(JSON.stringify(rejected.diagnostics)).not.toContain('/Users/bob')
    expect(JSON.stringify(rejected.diagnostics)).not.toContain(foreignPath)
  } finally {
    await Promise.all([router.close(), coord.close()])
    await rm(dir, { recursive: true, force: true })
  }
}, 20_000)

it('R0-1: reports bounded RouterToolRejection reasons and sanitized tool names without leaking paths', async () => {
  const sendFrame = async (
    round: { invocationId?: string; mode: 'coord' | 'zero_tool'; session?: string; tools: Set<string>; compact?: boolean } | undefined,
    sessionId: string,
    update: Record<string, unknown>,
    routerHome?: string,
  ) => {
    const recorded: RouterToolRejection[] = []
    const { output } = routerRoundWire({
      cwd: '/tmp/router-empty',
      port: 18791,
      systemPromptAppend: 'prompt',
      routerHome,
      onToolRejection: (rejection) => recorded.push(rejection),
      sessions: new Set(),
      round: () => round,
      deny() {},
    })
    const sink = new PassThrough()
    sink.resume()
    const failed = Promise.withResolvers<Error>()
    output.on('error', (err) => failed.resolve(err))
    output.pipe(sink)
    output.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } }) + '\n')
    const error = await failed.promise
    return { error, recorded }
  }

  const cases: {
    label: string
    round: { mode: 'coord'; session?: string; tools: Set<string>; compact?: boolean } | undefined
    sessionId: string
    update: Record<string, unknown>
    routerHome?: string
    expectedReason: RouterToolRejectionReason
    expectedDetailCode?: RouterToolRejectionDetail
    expectedFrameType: 'tool_call' | 'tool_call_update'
    expectedToolName?: string
  }[] = [
    {
      label: 'missing_round',
      round: undefined,
      sessionId: 's1',
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'mcp_hachimi_coord_list_workers' },
      expectedReason: 'missing_round',
      expectedFrameType: 'tool_call',
      expectedToolName: 'mcp_hachimi_coord_list_workers',
    },
    {
      label: 'wrong_session',
      round: { mode: 'coord', session: 's1', tools: new Set() },
      sessionId: 's2',
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-2', name: 'mcp_hachimi_coord_list_workers' },
      expectedReason: 'wrong_session',
      expectedFrameType: 'tool_call',
      expectedToolName: 'mcp_hachimi_coord_list_workers',
    },
    {
      label: 'compacting',
      round: { mode: 'coord', session: 's1', tools: new Set(), compact: true },
      sessionId: 's1',
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-3', name: 'mcp_hachimi_coord_list_workers' },
      expectedReason: 'compacting',
      expectedFrameType: 'tool_call',
      expectedToolName: 'mcp_hachimi_coord_list_workers',
    },
    {
      label: 'invalid_tool_call_id',
      round: { mode: 'coord', session: 's1', tools: new Set() },
      sessionId: 's1',
      update: { sessionUpdate: 'tool_call', toolCallId: 42, name: 'mcp_hachimi_coord_list_workers' },
      expectedReason: 'invalid_tool_call_id',
      expectedFrameType: 'tool_call',
      expectedToolName: 'mcp_hachimi_coord_list_workers',
    },
    {
      label: 'untracked_tool_update',
      round: { mode: 'coord', session: 's1', tools: new Set() },
      sessionId: 's1',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'untracked', status: 'completed' },
      expectedReason: 'untracked_tool_update',
      expectedFrameType: 'tool_call_update',
      expectedToolName: undefined,
    },
    {
      label: 'disallowed_tool read_file non_schema_path without leaking path',
      round: { mode: 'coord', session: 's1', tools: new Set() },
      sessionId: 's1',
      routerHome: '/Users/alice',
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-5', name: 'read_file', rawInput: { Path: '/Users/example/private-key.pem' } },
      expectedReason: 'disallowed_tool',
      expectedDetailCode: 'non_schema_path',
      expectedFrameType: 'tool_call',
      expectedToolName: 'read_file',
    },
    {
      label: 'disallowed_tool read_file schema_prefix_mismatch',
      round: { mode: 'coord', session: 's1', tools: new Set() },
      sessionId: 's1',
      routerHome: '/Users/alice',
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-5b', name: 'read_file', rawInput: { Path: '/Users/bob/.gemini/antigravity-cli/mcp/hachimi_coord/instructions.md' } },
      expectedReason: 'disallowed_tool',
      expectedDetailCode: 'schema_prefix_mismatch',
      expectedFrameType: 'tool_call',
      expectedToolName: 'read_file',
    },
    {
      label: 'disallowed_tool read_file schema_filename_disallowed',
      round: { mode: 'coord', session: 's1', tools: new Set() },
      sessionId: 's1',
      routerHome: '/Users/alice',
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-5c', name: 'read_file', rawInput: { Path: '/Users/alice/.gemini/antigravity-cli/mcp/hachimi_coord/README.md' } },
      expectedReason: 'disallowed_tool',
      expectedDetailCode: 'schema_filename_disallowed',
      expectedFrameType: 'tool_call',
      expectedToolName: 'read_file',
    },
    {
      label: 'disallowed_tool read_file schema_fs_containment on missing local home',
      round: { mode: 'coord', session: 's1', tools: new Set() },
      sessionId: 's1',
      routerHome: '/Users/alice',
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-5d', name: 'read_file', rawInput: { Path: '/Users/alice/.gemini/antigravity-cli/mcp/hachimi_coord/instructions.md' } },
      expectedReason: 'disallowed_tool',
      expectedDetailCode: 'schema_fs_containment',
      expectedFrameType: 'tool_call',
      expectedToolName: 'read_file',
    },
    {
      label: 'disallowed_tool run_command stays strictly forbidden',
      round: { mode: 'coord', session: 's1', tools: new Set() },
      sessionId: 's1',
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-5e', name: 'run_command', rawInput: { CommandLine: 'uname -a' } },
      expectedReason: 'disallowed_tool',
      expectedFrameType: 'tool_call',
      expectedToolName: 'run_command',
    },
    {
      label: 'disallowed_tool with path-like tool name sanitized',
      round: { mode: 'coord', session: 's1', tools: new Set() },
      sessionId: 's1',
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-6', name: '/etc/shadow/secret' },
      expectedReason: 'disallowed_tool',
      expectedFrameType: 'tool_call',
      expectedToolName: 'invalid_tool_name',
    },
  ]

  for (const c of cases) {
    const { error, recorded } = await sendFrame(c.round, c.sessionId, c.update, c.routerHome)
    expect(error, c.label).toBeInstanceOf(RouterToolForbiddenError)
    expect(error.message, c.label).toBe('router_tool_forbidden')
    const expectedRejection = {
      reason: c.expectedReason,
      ...(c.expectedDetailCode && { detailCode: c.expectedDetailCode }),
      frameType: c.expectedFrameType,
      ...(c.expectedToolName && { toolName: c.expectedToolName }),
    }
    expect(recorded, c.label).toEqual([expectedRejection])
    const diag = classifyRouterAcpError(error, { phase: 'wire', tier: 'neon' })
    expect(diag, c.label).toEqual({
      code: 'acp_protocol_error',
      tier: 'neon',
      detail: 'router_tool_forbidden:' + c.expectedReason + ':' + c.expectedFrameType
        + (c.expectedToolName ? ':' + c.expectedToolName : '')
        + (c.expectedDetailCode ? ':' + c.expectedDetailCode : ''),
      rejectionReason: c.expectedReason,
      ...(c.expectedDetailCode && { rejectionDetail: c.expectedDetailCode }),
      rejectedFrameType: c.expectedFrameType,
      ...(c.expectedToolName && { rejectedToolName: c.expectedToolName }),
    })
    expect(JSON.stringify(diag), c.label).not.toContain('private-key.pem')
    expect(JSON.stringify(diag), c.label).not.toContain('/etc/shadow')
    expect(JSON.stringify(diag), c.label).not.toContain('/Users/alice')
    expect(JSON.stringify(diag), c.label).not.toContain('/Users/bob')
  }

  // Unbounded detailCode injected into RouterToolForbiddenError is stripped before surfacing.
  const injected = new RouterToolForbiddenError({
    reason: 'disallowed_tool',
    detailCode: '/Users/example/secret.txt' as RouterToolRejectionDetail,
    frameType: 'tool_call',
    toolName: 'read_file',
  })
  expect(injected.rejection.detailCode).toBeUndefined()
  expect(JSON.stringify(classifyRouterAcpError(injected))).not.toContain('secret.txt')
})

it('R0-2: retries cold zero_tool !offer.model and succeeds on attempt 2 with exactly 1 prompt and balanced reservations', async () => {
  const reply = { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"ok":true}' } } }
  let fixturePath = ''
  let attemptsObserved = 0
  await usingRouter({ routerHideConfig: true, steps: [reply] }, async (f) => {
    fixturePath = join(f.dir, 'fixture.json')
    const channel = new ModelTierChannel(f.router)
    const res = await channel.inferResult('hydrogen', 'cold retry probe', new AbortController().signal, microUsage, 'foreground')
    expect(res).toMatchObject({ outcome: 'ok', text: '{"ok":true}', resolvedModel: 'gemini-4-hydrogen', resolvedTier: 'hydrogen' })
    expect(f.launches).toBe(2)
    expect(attemptsObserved).toBe(2)
    expect(f.budget.routerResidentBytes).toBe(20)
    const frames = (await f.wire()).trim().split('\n').map((line) => JSON.parse(line) as { pid: number; direction: string; line: string })
      .map((entry) => ({ ...entry, frame: JSON.parse(entry.line) as Record<string, unknown> }))
      .filter((entry) => entry.direction === 'in')
    const news = frames.filter((entry) => entry.frame.method === 'session/new')
    const prompts = frames.filter((entry) => entry.frame.method === 'session/prompt')
    expect(news).toHaveLength(2)
    expect(new Set(news.map((entry) => entry.pid)).size).toBe(2)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.pid).toBe(news[1]?.pid)
    await channel.close()
    expect(f.budget.routerResidentBytes).toBe(0)
  }, {
    modelRetryDelaysMs: [1, 2, 4],
    observePrompt(event) {
      if (event.kind === 'session' && event.mode === 'zero_tool') {
        attemptsObserved++
        if (attemptsObserved === 1 && fixturePath) {
          void writeFile(fixturePath, JSON.stringify({ routerHideConfig: false, steps: [reply] }))
        }
      }
    },
  })
})

it('R0-2: retries warm reused zero_tool !offer.model and succeeds on fresh process with exactly 1 prompt for turn 2', async () => {
  const reply = { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"warm":true}' } } }
  let fixturePath = ''
  let turn2Started = false
  let turn2Sessions = 0
  await usingRouter({ routerHideConfig: false, steps: [reply] }, async (f) => {
    fixturePath = join(f.dir, 'fixture.json')
    const channel = new ModelTierChannel(f.router)

    // Turn 1 warms the zero_tool process and leaves it resident in this.hot.
    expect(await channel.infer('hydrogen', 'warm seed', new AbortController().signal, microUsage, 'foreground')).toBe('{"warm":true}')
    expect(f.launches).toBe(1)
    expect(f.budget.routerResidentBytes).toBe(20)

    // Turn 2 reuses the warm process, encounters !offer.model, stops it, and retries on a fresh process.
    await writeFile(fixturePath, JSON.stringify({ routerHideConfig: true, steps: [reply] }))
    turn2Started = true
    const turn2 = await channel.inferResult('hydrogen', 'warm retry', new AbortController().signal, microUsage, 'foreground')
    expect(turn2).toMatchObject({ outcome: 'ok', text: '{"warm":true}', resolvedModel: 'gemini-4-hydrogen' })
    expect(turn2Sessions).toBe(2)
    expect(f.launches).toBe(2)
    expect(f.budget.routerResidentBytes).toBe(20)

    const frames = (await f.wire()).trim().split('\n').map((line) => JSON.parse(line) as { pid: number; direction: string; line: string })
      .map((entry) => ({ ...entry, frame: JSON.parse(entry.line) as Record<string, unknown> }))
      .filter((entry) => entry.direction === 'in')
    const news = frames.filter((entry) => entry.frame.method === 'session/new')
    const prompts = frames.filter((entry) => entry.frame.method === 'session/prompt')
    // 1 for turn 1 (pid1) + 1 warm attempt for turn 2 (pid1) + 1 retry for turn 2 (pid2)
    expect(news).toHaveLength(3)
    expect(news[1]?.pid).toBe(news[0]?.pid)
    expect(news[2]?.pid).not.toBe(news[0]?.pid)
    // Exactly 1 prompt for turn 1 (pid1) and 1 prompt for turn 2 (pid2).
    expect(prompts).toHaveLength(2)
    expect(prompts[0]?.pid).toBe(news[0]?.pid)
    expect(prompts[1]?.pid).toBe(news[2]?.pid)

    await channel.close()
    expect(f.budget.routerResidentBytes).toBe(0)
  }, {
    modelRetryDelaysMs: [1, 2, 4],
    observePrompt(event) {
      if (turn2Started && event.kind === 'session' && event.mode === 'zero_tool') {
        turn2Sessions++
        if (turn2Sessions === 1 && fixturePath) {
          void writeFile(fixturePath, JSON.stringify({ routerHideConfig: false, steps: [reply] }))
        }
      }
    },
  })
})

it('R0-2: exhausts zero_tool !offer.model retries with router_model_unreported, 0 prompts, and 0 resident bytes', async () => {
  const errors: unknown[] = []
  const diagnostics: ModelTierDiagnostic[] = []
  await usingRouter({ routerHideConfig: true, steps: [] }, async (f) => {
    const status = await f.router.execute({
      mode: 'zero_tool',
      tier: 'hydrogen',
      usage: microUsage,
      blocks: [{ type: 'text', text: 'always unreported' }],
      signal: new AbortController().signal,
      text() {},
      onDiagnostic: (diag) => diagnostics.push(diag),
    })
    expect(status).toBe('failed')
    expect(f.launches).toBe(4)
    expect(errors).toHaveLength(1)
    expect((errors[0] as Error).message).toBe('router_model_unreported')
    expect(diagnostics.at(-1)).toMatchObject({
      code: 'model_unavailable',
      detail: 'router_model_unreported',
      executorStatus: 'failed',
    })
    expect(await f.wire()).not.toContain('session/prompt')
    expect(f.budget.routerResidentBytes).toBe(0)
  }, {
    modelRetryDelaysMs: [1, 2, 4],
    onError: (error) => errors.push(error),
  })
})

it('R0-2: aborts cleanly during zero_tool backoff, preserves channel watchdog deadline, and honors foreground preemption', async () => {
  // 1. Caller cancellation during backoff stops retrying immediately.
  const firstStopped = Promise.withResolvers<void>()
  await usingRouter({ routerHideConfig: true, steps: [] }, async (f) => {
    const controller = new AbortController()
    const run = f.router.execute({
      mode: 'zero_tool',
      tier: 'hydrogen',
      usage: microUsage,
      blocks: [{ type: 'text', text: 'cancel during backoff' }],
      signal: controller.signal,
      text() {},
    })
    await firstStopped.promise
    await expect.poll(() => f.budget.routerResidentBytes, poll).toBe(0)
    controller.abort('caller_cancelled')
    expect(await run).toBe('cancelled')
    expect(f.launches).toBe(1)
    expect(await f.wire()).not.toContain('session/prompt')
    expect(f.budget.routerResidentBytes).toBe(0)
  }, {
    modelRetryDelaysMs: [10_000, 10_000, 10_000],
    observePrompt(event) {
      if (event.kind === 'session' && event.mode === 'zero_tool') firstStopped.resolve()
    },
  })

  // 2. Original channel watchdog deadline is preserved across retries (not reset).
  await usingRouter({ routerHideConfig: true, steps: [] }, async (f) => {
    const channel = new ModelTierChannel(f.router)
    const res = await channel.inferResult('hydrogen', 'watchdog during backoff', new AbortController().signal, microUsage, 'foreground', {
      timeoutMs: 120,
    })
    expect(res).toMatchObject({
      outcome: 'failed',
      diagnostic: { code: 'timeout', detail: 'channel_watchdog_timeout', executorStatus: 'cancelled' },
    })
    expect(f.launches).toBe(1)
    expect(f.budget.routerResidentBytes).toBe(0)
  }, { modelRetryDelaysMs: [5_000, 5_000, 5_000] })

  // 3. Foreground request preempts a background zero_tool job sleeping in retry backoff.
  const bgAttempted = Promise.withResolvers<void>()
  const reply = { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"fg":true}' } } }
  await usingRouter({ routerHideConfig: true, steps: [reply] }, async (f) => {
    const channel = new ModelTierChannel(f.router)
    const signal = new AbortController().signal
    const bgPromise = channel.inferResult('hydrogen', 'bg retrying', signal, microUsage, 'background')
    await bgAttempted.promise
    await expect.poll(() => f.budget.routerResidentBytes, poll).toBe(0)

    await writeFile(join(f.dir, 'fixture.json'), JSON.stringify({ routerHideConfig: false, steps: [reply] }))
    const fgPromise = channel.inferResult('hydrogen', 'fg preempt', signal, microUsage, 'foreground')

    const [bgRes, fgRes] = await Promise.all([bgPromise, fgPromise])
    expect(bgRes).toMatchObject({
      outcome: 'preempted',
      diagnostic: { code: 'preempted', detail: 'preempted', executorStatus: 'cancelled' },
    })
    expect(fgRes).toMatchObject({ outcome: 'ok', text: '{"fg":true}' })
    expect(f.launches).toBe(2)
    expect(f.budget.routerResidentBytes).toBe(20)
    await channel.close()
    expect(f.budget.routerResidentBytes).toBe(0)
  }, {
    modelRetryDelaysMs: [10_000, 10_000, 10_000],
    observePrompt(event) {
      if (event.kind === 'session' && event.mode === 'zero_tool') bgAttempted.resolve()
    },
  })
}, 15_000)

it('R0-2: blocks zero_tool retry when stopping the failed negotiation process is unconfirmed (drained=false)', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-r02-unconfirmed-')))
  const cwd = await prepareRouterCwd(dir)
  const scenarioPath = join(dir, 'fixture.json')
  const wireLog = join(dir, 'wire')
  const reply = { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'must-not-run' } } }
  await writeFile(scenarioPath, JSON.stringify({ routerHideConfig: true, steps: [reply] }))
  const coord = await createRouterCoordServer()
  const budget = createMemoryBudget({
    probe: () => ({ hostMemAvailable: gatewayReserveBytes + 2000, cgroupAvailable: Infinity }),
    startupPeakBytes: 150, steadyBytes: 150, routerBytes: 20, maxPhysicalWorkerSlots: 2,
  })
  let launches = 0
  const router = new RouterAcpExecutor({
    cwd,
    port: coord.port,
    available: () => true,
    async launch() {
      launches++
      const transport = launchAcpProcess({
        executable: process.execPath,
        cwd,
        args: [fileURLToPath(fake), ...routerArgs, '--agent', zeroToolAgentName],
        fakeAgy: { scenarioPath, dumpPath: join(dir, 'dump'), gateDir: dir, wireLog },
      }, true)
      if (launches === 1) {
        return { ...transport, drained: () => false }
      }
      return transport
    },
    async cleanup() {},
  }, budget.reserveRouterResident, { modelRetryDelaysMs: [1, 2, 4] })
  try {
    const status = await router.execute({
      mode: 'zero_tool',
      tier: 'hydrogen',
      usage: microUsage,
      blocks: [{ type: 'text', text: 'unconfirmed drain' }],
      signal: new AbortController().signal,
      text() {},
    })
    expect(status).toBe('interrupted_unknown')
    expect(launches).toBe(1)
    expect(await readFile(wireLog, 'utf8')).not.toContain('session/prompt')
    expect(budget.routerResidentBytes).toBe(0)
  } finally {
    await Promise.all([router.close(), coord.close()])
    await rm(dir, { recursive: true, force: true })
  }
})

it('R1-0A: enforces fail-closed local missing-home, bounded read_file sub-classifications, and escaping symlink rejection', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-r10a-diag-')))
  try {
    const home = join(dir, 'router-home')
    const mcpDir = join(home, '.gemini/antigravity-cli/mcp/hachimi_coord')
    const outsideSecret = join(dir, 'outside-secret.txt')
    await mkdir(mcpDir, { recursive: true, mode: 0o700 })
    await writeFile(outsideSecret, 'top-secret', { mode: 0o600 })

    const instructionsPath = join(mcpDir, 'instructions.md')
    // Valid lexical path under existing local home before file materializes.
    expect(isAllowedRouterWireTool('read_file', { Path: instructionsPath }, home)).toBe(true)
    expect(diagnoseRouterWireToolRejection('read_file', { Path: instructionsPath }, home)).toBeUndefined()

    // Disallowed filename inside hachimi_coord directory -> schema_filename_disallowed.
    expect(diagnoseRouterWireToolRejection('read_file', { Path: join(mcpDir, 'metadata.json') }, home)).toBe('schema_filename_disallowed')
    expect(diagnoseRouterWireToolRejection('read_file', { Path: join(mcpDir, 'sub/instructions.md') }, home)).toBe('schema_filename_disallowed')

    // Valid schema path with mismatched home prefix -> schema_prefix_mismatch.
    const symlinkBase = join(dir, 'var-alias')
    await symlink(dir, symlinkBase)
    const aliasedPath = join(symlinkBase, 'router-home/.gemini/antigravity-cli/mcp/hachimi_coord/instructions.md')
    expect(isAllowedRouterWireTool('read_file', { Path: aliasedPath }, home)).toBe(false)
    expect(diagnoseRouterWireToolRejection('read_file', { Path: aliasedPath }, home)).toBe('schema_prefix_mismatch')

    // Non-schema paths (foreign server, arbitrary file, missing Path) -> non_schema_path.
    expect(diagnoseRouterWireToolRejection('read_file', { Path: join(home, '.gemini/antigravity-cli/mcp/hachimi_workbench/instructions.md') }, home)).toBe('non_schema_path')
    expect(diagnoseRouterWireToolRejection('read_file', { Path: outsideSecret }, home)).toBe('non_schema_path')
    expect(diagnoseRouterWireToolRejection('read_file', {}, home)).toBe('non_schema_path')

    // Escaping symlink target & escaping directory symlink -> schema_fs_containment.
    await symlink(outsideSecret, instructionsPath)
    expect(isAllowedRouterWireTool('read_file', { Path: instructionsPath }, home)).toBe(false)
    expect(diagnoseRouterWireToolRejection('read_file', { Path: instructionsPath }, home)).toBe('schema_fs_containment')

    const escapedDir = join(home, '.gemini/antigravity-cli/mcp/hachimi_coord_1234abcd')
    await symlink(dir, escapedDir)
    expect(isAllowedRouterWireTool('read_file', { Path: join(escapedDir, 'instructions.md') }, home)).toBe(false)
    expect(diagnoseRouterWireToolRejection('read_file', { Path: join(escapedDir, 'instructions.md') }, home)).toBe('schema_fs_containment')

    // Verify routerRoundWire surfaces escaping symlink as bounded schema_fs_containment without leaking paths.
    const recorded: RouterToolRejection[] = []
    const { output } = routerRoundWire({
      cwd: '/tmp/router-empty',
      port: 18791,
      systemPromptAppend: 'prompt',
      routerHome: home,
      onToolRejection: (rejection) => recorded.push(rejection),
      sessions: new Set(),
      round: () => ({ mode: 'coord', session: 's1', tools: new Set() }),
      deny() {},
    })
    const sink = new PassThrough()
    sink.resume()
    const failed = Promise.withResolvers<Error>()
    output.on('error', (err) => failed.resolve(err))
    output.pipe(sink)
    output.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 'esc-1', name: 'read_file', rawInput: { Path: instructionsPath } } },
    }) + '\n')
    const wireErr = await failed.promise
    expect(recorded).toEqual([{
      reason: 'disallowed_tool',
      detailCode: 'schema_fs_containment',
      frameType: 'tool_call',
      toolName: 'read_file',
    }])
    const wireDiag = classifyRouterAcpError(wireErr, { phase: 'wire', tier: 'neon' })
    expect(wireDiag).toMatchObject({
      code: 'acp_protocol_error',
      detail: 'router_tool_forbidden:disallowed_tool:tool_call:read_file:schema_fs_containment',
      rejectionReason: 'disallowed_tool',
      rejectionDetail: 'schema_fs_containment',
      rejectedToolName: 'read_file',
    })
    expect(JSON.stringify(wireDiag)).not.toContain(dir)
    expect(JSON.stringify(wireDiag)).not.toContain('outside-secret.txt')

    // Removing local home fails closed unless remoteHome: true is explicitly specified.
    await rm(home, { recursive: true, force: true })
    expect(isAllowedRouterWireTool('read_file', { Path: instructionsPath }, home)).toBe(false)
    expect(diagnoseRouterWireToolRejection('read_file', { Path: instructionsPath }, home)).toBe('schema_fs_containment')
    expect(isAllowedRouterWireTool('read_file', { Path: instructionsPath }, home, { remoteHome: true })).toBe(true)
    expect(diagnoseRouterWireToolRejection('read_file', { Path: instructionsPath }, home, { remoteHome: true })).toBeUndefined()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it.skipIf(process.platform !== 'darwin')('R1-0A: canonicalizes macOS symlinked router home once at launch and makes cleanup idempotent after removal', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-r10a-mac-')))
  const sourceHome = join(dir, 'source-home')
  const cli = agyCliDir(sourceHome)
  await mkdir(cli, { recursive: true })
  await writeFile(join(cli, routerTokenName), 'synthetic-oauth-state', { mode: 0o600 })
  try {
    const profile = await macRouterProfile({
      executable: process.execPath,
      dataDir: dir,
      sourceHome,
      port: 18791,
      proxyKey: 'fixture',
    })
    try {
      // 1. Symlinked ancestor simulating macOS /var -> /private/var
      const realHomeA = join(dir, 'real-home-a')
      await mkdir(realHomeA, { mode: 0o700 })
      const varAlias = join(dir, 'var-alias')
      await symlink(dir, varAlias)
      const symlinkedHomeA = join(varAlias, 'real-home-a')

      const launchA = await profile.prepare(symlinkedHomeA, 'coord')
      expect(launchA.home).toBe(realHomeA)
      expect(launchA.seatbeltProfile).toBe(join(realHomeA, 'router.sb'))
      expect(await readFile(launchA.seatbeltProfile!, 'utf8')).toContain(`(subpath ${JSON.stringify(realHomeA)})`)
      expect(profile.available()).toBe(true)

      // Wire validation with canonical launch.home succeeds for canonical instructions.md and rejects non-canonical alias.
      const canonicalInstructions = join(realHomeA, '.gemini/antigravity-cli/mcp/hachimi_coord/instructions.md')
      const aliasedInstructions = join(symlinkedHomeA, '.gemini/antigravity-cli/mcp/hachimi_coord/instructions.md')
      expect(isAllowedRouterWireTool('read_file', { Path: canonicalInstructions }, launchA.home)).toBe(true)
      expect(isAllowedRouterWireTool('read_file', { Path: aliasedInstructions }, launchA.home)).toBe(false)
      expect(diagnoseRouterWireToolRejection('read_file', { Path: aliasedInstructions }, launchA.home)).toBe('schema_prefix_mismatch')

      // Remove BOTH the real home and symlink alias BEFORE cleanup, then call cleanup twice (simulating localRouterTransport seal + catch finally).
      await rm(realHomeA, { recursive: true, force: true })
      await rm(varAlias, { force: true })
      await expect(profile.cleanup(symlinkedHomeA)).resolves.toBeUndefined()
      await expect(profile.cleanup(symlinkedHomeA)).resolves.toBeUndefined()
      await expect(profile.cleanup(realHomeA)).resolves.toBeUndefined()
      // Active home entry was cleanly removed via stored canonical alias, so profile remains available!
      expect(profile.available()).toBe(true)

      // 2. Direct symlink home itself (directLink -> realHomeB) also canonicalizes & cleans up idempotently after removal.
      const realHomeB = join(dir, 'real-home-b')
      await mkdir(realHomeB, { mode: 0o700 })
      const directLink = join(dir, 'direct-home-link')
      await symlink(realHomeB, directLink)
      const launchB = await profile.prepare(directLink, 'zero_tool')
      expect(launchB.home).toBe(realHomeB)
      expect(profile.available()).toBe(true)
      await rm(directLink, { force: true })
      await rm(realHomeB, { recursive: true, force: true })
      await expect(profile.cleanup(directLink)).resolves.toBeUndefined()
      await expect(profile.cleanup(directLink)).resolves.toBeUndefined()
      expect(profile.available()).toBe(true)
    } finally {
      await profile.cleanup()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('R2-1: launches coord with --agent hachimi-router, writes frontmatter-only agent definition, and exposes static 12-tool reference once', async () => {
  expect(routerLaunchArgs('coord')).toEqual([...routerArgs, '--agent', routerAgentName])
  expect(routerLaunchArgs('coord', { mac: true })).toEqual([...routerArgs.filter((arg) => arg !== '--sandbox'), '--agent', routerAgentName])
  expect(routerLaunchArgs('coord', { bwrap: true })).toEqual([...routerArgs.filter((arg) => arg !== '--sandbox'), '--agent', routerAgentName])
  expect(routerLaunchArgs('zero_tool')).toEqual([...routerArgs, '--agent', zeroToolAgentName])

  const fullProfile = readRouterAgentProfile()
  const definition = routerAgentDefinition()
  const body = readRouterPromptBody()
  expect(definition.endsWith('\n---\n')).toBe(true)
  expect(definition).toContain('name: hachimi-router')
  expect(definition).toContain('excludeDefaultComponents: true')
  expect(definition).toContain('tools: []')
  expect(definition).not.toContain(body)
  expect(fullProfile.startsWith(definition)).toBe(true)
  expect(fullProfile.slice(definition.length).trim()).toBe(body)

  expect(body).not.toMatch(/^---\n/u)
  expect(body).toContain('ServerName: "hachimi_coord"')
  expect(body).toContain('call_mcp_tool')
  expect(body).toContain('pointer')
  expect(body).toContain('cursor')
  for (const toolName of routerToolNames) {
    expect(body).toContain('`' + toolName + '`')
  }

  // Verify fixtureGatewayRouter launches coord with --agent hachimi-router and stages frontmatter-only hachimi-router.md.
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-r21-router-')))
  const scenarioPath = join(dir, 'scenario.json')
  const dumpPath = join(dir, 'dump')
  const wireLog = join(dir, 'wire')
  await writeFile(scenarioPath, JSON.stringify({
    version: '1.5.30',
    steps: [
      { type: 'mcp_call', server: 'hachimi_coord', name: 'list_workers', lazy: true, arguments: {}, expect: '[]' },
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'r2-1-ok' } } },
    ],
  }))
  const budget = createMemoryBudget({
    probe: () => ({ hostMemAvailable: gatewayReserveBytes + 2000, cgroupAvailable: Infinity }),
    startupPeakBytes: 150, steadyBytes: 150, routerBytes: 20, maxPhysicalWorkerSlots: 2,
  })
  const gateway = await fixtureGatewayRouter(
    dir,
    {
      executable: process.execPath,
      cwd: dir,
      args: [fileURLToPath(fake), 'acp'],
      environment: { FAKE_AGY_REQUIRE_PROFILE: '1' },
      fakeAgy: { scenarioPath, dumpPath, gateDir: dir, wireLog },
    },
    budget,
    () => {},
    () => {},
  )
  try {
    const release = budget.reserveRouter()!
    const signal = new AbortController().signal
    const grant = gateway.coord.issue(worker as Parameters<typeof gateway.coord.issue>[0], signal, () => true, () => [], () => {})
    const seen: string[] = []
    try {
      const status = await gateway.model({
        usage: { role: 'router', origin: 'router_coord' },
        userText: 'check workers',
        attachmentIds: [],
        tool: () => [],
        coordination: grant.server,
        signal,
        text: (delta) => seen.push(delta),
        onDisconnected: grant.revoke,
      })
      expect(status).toBe('completed')
      expect(seen.join('')).toContain('r2-1-ok')
    } finally {
      grant.revoke()
      release()
    }
    const dumped = JSON.parse(await readFile(dumpPath, 'utf8')) as { argv: string[] }
    expect(dumped.argv).toContain('--agent')
    expect(dumped.argv).toContain(routerAgentName)
    const wire = (await readFile(wireLog, 'utf8')).trim().split('\n')
      .map((line) => JSON.parse(JSON.parse(line).line) as { method?: string; params?: { _meta?: unknown } })
    const sessionNew = wire.find((frame) => frame.method === 'session/new')
    expect(sessionNew?.params?._meta).toEqual({ antigravity: { systemPrompt: { append: body } } })
  } finally {
    await gateway.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 20_000)

it('prepareRouterCwd enforces 0555 across SGID parents, concurrent init, and legacy 0550 while rejecting tampered paths', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-router-cwd-')))
  try {
    // SGID parent directory inheritance does not leak 02000 into router-empty
    const sgidParent = join(root, 'sgid-parent')
    await mkdir(sgidParent, { mode: 0o750 })
    try { chmodSync(sgidParent, 0o2750) } catch { /* OS/FS may disallow SGID in tmpdir */ }
    const sgidCwd = await prepareRouterCwd(sgidParent)
    expect(statSync(sgidCwd).mode & 0o7777).toBe(0o555)

    // Concurrent initialization succeeds cleanly
    const concurrentParent = join(root, 'concurrent')
    await mkdir(concurrentParent, { mode: 0o755 })
    const results = await Promise.all([prepareRouterCwd(concurrentParent), prepareRouterCwd(concurrentParent)])
    expect(results).toEqual([join(concurrentParent, 'router-empty'), join(concurrentParent, 'router-empty')])
    expect(statSync(results[0]).mode & 0o7777).toBe(0o555)

    // Legacy empty 0550 directory owned by current user is normalized to 0555
    const legacyParent = join(root, 'legacy')
    await mkdir(legacyParent, { mode: 0o755 })
    await mkdir(join(legacyParent, 'router-empty'), { mode: 0o550 })
    await chmod(join(legacyParent, 'router-empty'), 0o550)
    const legacyCwd = await prepareRouterCwd(legacyParent)
    expect(statSync(legacyCwd).mode & 0o7777).toBe(0o555)

    // Tampered writable 0755 directory is still rejected (never silently chmodded)
    const writableParent = join(root, 'writable')
    await mkdir(writableParent, { mode: 0o755 })
    await mkdir(join(writableParent, 'router-empty'), { mode: 0o755 })
    await chmod(join(writableParent, 'router-empty'), 0o755)
    await expect(prepareRouterCwd(writableParent)).rejects.toThrow('router_cwd_invalid')

    // Non-empty 0550 directory is rejected
    const nonEmptyParent = join(root, 'non-empty')
    await mkdir(nonEmptyParent, { mode: 0o755 })
    await mkdir(join(nonEmptyParent, 'router-empty'), { mode: 0o755 })
    await writeFile(join(nonEmptyParent, 'router-empty', 'leak.txt'), 'nope')
    await chmod(join(nonEmptyParent, 'router-empty'), 0o550)
    await expect(prepareRouterCwd(nonEmptyParent)).rejects.toThrow('router_cwd_invalid')
    await chmod(join(nonEmptyParent, 'router-empty'), 0o755)

    // Symlink is rejected without following
    const linkParent = join(root, 'symlink')
    await mkdir(linkParent, { mode: 0o755 })
    await symlink(legacyCwd, join(linkParent, 'router-empty'))
    await expect(prepareRouterCwd(linkParent)).rejects.toThrow('router_cwd_invalid')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
