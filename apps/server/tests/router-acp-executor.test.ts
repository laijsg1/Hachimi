import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { pipeline } from 'node:stream/promises'
import { expect, it } from 'vitest'
import { launchAcpProcess } from '../src/acp/process-launcher.ts'
import { ModelTierChannel } from '../src/acp/model-tier-channel.ts'
import { RouterAcpExecutor } from '../src/acp/router-acp-executor.ts'
import { createSessionCache, prepareSessionCacheRoot } from '../src/acp/session-cache-home.ts'
import type { RouterContinuation, RouterSetup } from '../src/acp/router-acp-executor.ts'
import { readRouterPromptBody } from '../src/acp/router-profile.ts'
import { assertRouterCwd, routerArgs, scopedRouterInput, zeroToolPrompt } from '../src/acp/scoped-router.ts'
import { createMemoryBudget, gatewayReserveBytes, routerReserveBytes } from '../src/services/memory-budget.ts'
import { modelIntentVerifier, verifyRouterIntent } from '../src/services/router-intent-guard.ts'
import { createRouterCoordServer } from '../src/services/router-coord-server.ts'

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
  const cwd = join(dir, 'router-empty')
  await mkdir(cwd, { mode: 0o555 })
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
        executable: process.execPath, cwd, home: storage?.home, args: [fileURLToPath(fake), ...routerArgs],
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

it('reserves 256 MiB while resident, refuses under pressure, and allows Router with all Worker slots occupied', async () => {
  expect(routerReserveBytes).toBe(256 * 1024 ** 2)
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
    await expect.poll(() => f.budget.routerResidentBytes, poll).toBe(0)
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
  })
})

it('recycles the hot process when negotiation omits offer.model instead of keeping it sticky', async () => {
  const offers: (string | null)[] = []
  await usingRouter({ routerHideConfig: true, steps: [] }, async (f) => {
    expect((await f.run('coord without model')).status).toBe('completed')
    expect(f.launches).toBe(1)
    expect(f.budget.routerResidentBytes).toBe(0)

    const channel = new ModelTierChannel(f.router)
    expect(await channel.infer('neon', 'zero tool without model', new AbortController().signal, microUsage)).toBeUndefined()
    expect(f.launches).toBe(2)
    expect(f.budget.routerResidentBytes).toBe(0)

    await writeFile(join(f.dir, 'fixture.json'), JSON.stringify({ routerHideConfig: false, steps: [] }))
    expect((await f.run('coord with model')).status).toBe('completed')
    expect(f.launches).toBe(3)
    expect(f.budget.routerResidentBytes).toBe(20)
    expect(offers).toEqual([null, null, 'gemini-4-neon'])
  }, { onNegotiated: (offer) => offers.push(offer.model) })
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
  const cwd = join(dir, 'router-empty')
  await mkdir(cwd, { mode: 0o555 })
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
