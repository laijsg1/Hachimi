import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { pipeline } from 'node:stream/promises'
import { expect, it } from 'vitest'
import { launchAcpProcess } from '../src/acp/process-launcher.ts'
import { RouterAcpExecutor } from '../src/acp/router-acp-executor.ts'
import { assertRouterCwd, routerArgs, scopedRouterInput } from '../src/acp/scoped-router.ts'
import { createMemoryBudget, gatewayReserveBytes, routerReserveBytes } from '../src/services/memory-budget.ts'
import { createRouterCoordServer } from '../src/services/router-coord-server.ts'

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
  let launches = 0
  const memory = { hostMemAvailable: gatewayReserveBytes + 2000, cgroupAvailable: Infinity }
  const budget = createMemoryBudget({ probe: () => memory, startupPeakBytes: 150, steadyBytes: 150, routerBytes: 20, maxPhysicalWorkerSlots: 2 })
  const router = new RouterAcpExecutor({
    cwd, port: coord.port, available: () => true,
    async launch() {
      launches++
      return launchAcpProcess({
        executable: process.execPath, cwd, args: [fileURLToPath(fake), ...routerArgs],
        fakeAgy: { scenarioPath: path, dumpPath, gateDir: dir, wireLog },
      }, true)
    },
    async cleanup() {},
  }, budget.reserveRouterResident, options)
  return {
    dir, cwd, coord, router, budget, memory,
    get launches() { return launches },
    async wire() { return readFile(wireLog, 'utf8') },
    async run(userText: string, signal = new AbortController().signal, disconnected = () => {}) {
      const release = budget.reserveRouter()
      if (!release) throw new Error('Router contention')
      const round = coord.issue(worker as Parameters<typeof coord.issue>[0], signal, () => true, () => [], disconnected)
      const seen: string[] = []
      try {
        const status = await router.execute({ blocks: [{ type: 'text', text: userText }], coordination: round.server,
          signal, text: (delta) => seen.push(delta), onDisconnected: () => { round.revoke(); disconnected() } })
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
    expect(Array.from((await f.wire()).matchAll(/session\/new/gu))).toHaveLength(32)
    expect(await f.wire()).not.toContain('session/set_mode')
    expect(await f.wire()).toContain('effort')
    expect((await f.run('after rotation')).status).toBe('completed')
    expect(f.launches).toBe(2)
  }, { onNegotiated: (offer) => offers.push([offer.model, offer.thoughtLevel, 'modeId' in offer ? String(offer.modeId) : undefined]) })
})

it('falls back to the currently offered model and thought when requested preferences are absent', async () => {
  await usingRouter({ steps: [] }, async (f) => {
    expect((await f.run('round')).status).toBe('completed')
    expect(await f.wire()).not.toContain('session/set_config_option')
  }, { model: 'missing', thought: 'missing' })
})

it.each([
  { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: '1', name: 'run_command' } },
  { type: 'router_tool', name: 'stop_worker', callId: '1', input: {} },
  { type: 'fault', mode: 'invalid_json' },
])('retires the process on a forbidden ACP event or corrupt frame $type', async (entry) => {
  await usingRouter({ steps: [], variants: [{ startsWith: 'fail', steps: [entry] }] }, async (f) => {
    let disconnected = 0
    expect((await f.run('fail', undefined, () => { disconnected++ })).status).toBe('cancelled')
    expect(disconnected).toBeGreaterThan(0)
    expect(f.budget.routerResidentBytes).toBe(0)
    expect((await f.run('next')).status).toBe('completed')
    expect(f.launches).toBe(2)
  })
})

it('permits only signed-name coordination tools and retires on a denied request', async () => {
  const options = [{ kind: 'allow_always', optionId: 'always', name: 'Always' }, { kind: 'allow_once', optionId: 'once', name: 'Once' }]
  const permission = (name: string, expect: object) => ({ type: 'permission', toolCall: { toolCallId: '1', name }, options, expect })
  await usingRouter({ steps: [], variants: [
    { startsWith: 'allow', steps: [permission('mcp_hachimi_coord_1a2b3c4d.list_workers', { outcome: 'selected', optionId: 'once' })] },
    { startsWith: 'deny', steps: [permission('list_workers', { outcome: 'cancelled' })] },
  ] }, async (f) => {
    expect((await f.run('allow')).status).toBe('completed')
    expect((await f.run('deny')).status).toBe('cancelled')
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
    const valid = frame('session/new', { cwd: f.cwd, mcpServers: [grant.server] })
    const gate = scopedRouterInput(f.cwd, f.coord.port)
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
