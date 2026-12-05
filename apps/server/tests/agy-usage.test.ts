import { once } from 'node:events'
import { access, readFile, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { agyUsageResponseSchema, pairingCreateResponseSchema, pairingRedeemResponseSchema } from '@hachimi/protocol'
import { expect, test, vi } from 'vitest'
import { createIsolation, startIsolatedServer } from '../../../tools/hachimi-ctl/src/isolated-process.ts'
import * as authExecutors from '../src/acp/auth-executor.ts'
import { createAgyAuth } from '../src/services/agy-auth.ts'
import { createMemoryBudget } from '../src/services/memory-budget.ts'
import { createAuthExecutor } from '../src/acp/auth-executor.ts'
import { connectAuthSocket, createAuthSocket } from '../src/acp/auth-socket.ts'

const tier = { id: 'pro-tier', name: 'Google AI Pro', upgradeUri: 'https://antigravity.google/g1-upgrade' }
const usageArgs = ['-p', '/usage', '--output-format', 'json']

async function fixture() {
  const isolation = await createIsolation()
  const directory = join(isolation.root, 'auth')
  const launch = {
    cwd: isolation.workspace, executable: isolation.executable, args: ['acp'],
    environment: { ...isolation.environment, FAKE_AGY_AUTH_DIR: directory, FAKE_AGY_AUTH_STATE: 'signed_in' },
  }
  return { ...isolation, launch, directory }
}

async function listen(socket: ReturnType<typeof createAuthSocket>, path: string) {
  socket.server.listen(path)
  await once(socket.server, 'listening')
}

test.each(['direct', 'socket'])('usage via %s shares probes, keeps its cached value, and invalidates on login and logout', async (transport) => {
  const f = await fixture()
  const log = join(f.workspace, 'usage.jsonl')
  const wrapper = await readFile(f.executable, 'utf8')
  const newline = wrapper.indexOf('\n') + 1
  await writeFile(f.executable, wrapper.slice(0, newline) + `
import { appendFileSync } from 'node:fs'
if (process.argv[2] === '-p') {
  appendFileSync('usage.jsonl', JSON.stringify({ args: process.argv.slice(2), home: process.env.HOME }) + '\\n')
}
` + wrapper.slice(newline))
  const executor = createAuthExecutor(f.launch)
  const socket = transport === 'socket' ? createAuthSocket(executor) : undefined
  const path = join(f.root, 'auth.sock')
  if (socket) await listen(socket, path)
  const auth = socket ? connectAuthSocket(path) : executor
  let now = 1_800_000_000_000
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  const readCount = async () => (await readFile(log, 'utf8')).trim().split('\n').length
  try {
    const [first, forced, third] = await Promise.all([auth.usage(), auth.usage(true), auth.usage()])
    expect(first).toEqual(forced)
    expect(first).toEqual(third)
    expect(first).toMatchObject({
      tier, fetchedAtMs: now, description: 'Antigravity model quotas',
      groups: [
        { name: 'Gemini Models', buckets: [{ remainingFraction: 0.84, resetTime: '2026-12-01T12:00:00Z' }, { remainingFraction: 0.2 }] },
        { name: 'Claude and GPT models', buckets: [{ remainingFraction: 0.625 }, { remainingFraction: 0 }] },
      ],
    })
    expect(await auth.status(undefined, false)).toMatchObject({ tier, state: 'signed_in' })
    expect(JSON.parse(await readFile(log, 'utf8'))).toEqual({ args: usageArgs, home: f.environment.HOME })
    now += 59_999
    expect(await auth.usage()).toEqual(first)
    expect(await readCount()).toBe(1)
    now += 1
    expect(await auth.usage()).toEqual(first)
    now += 1
    expect(await auth.usage(true)).toMatchObject({ fetchedAtMs: now })
    expect(await readCount()).toBe(2)

    const login = await auth.start('code', 'owner')
    await expect(auth.usage()).rejects.toMatchObject({ code: 409, message: 'auth_busy' })
    await auth.complete(login.id, 'test-code', 'owner')
    await expect.poll(async () => (await auth.status('owner', false)).attempt?.phase).toBe('succeeded')
    expect((await auth.status(undefined, false)).tier).toBeUndefined()
    now += 1
    expect(await auth.usage()).toMatchObject({ fetchedAtMs: now, tier })
    expect(await readCount()).toBe(3)

    await auth.logout()
    expect((await auth.status(undefined, false)).tier).toBeUndefined()
    await expect(auth.usage()).rejects.toMatchObject({ code: 409, message: 'agy_signed_out' })
  } finally {
    clock.mockRestore()
    await auth.close()
    await socket?.close()
    await f.cleanup()
  }
}, 15_000)

test('logging out while a forced read is running discards it and terminates the CLI', async () => {
  const f = await fixture()
  const wrapper = await readFile(f.executable, 'utf8')
  const newline = wrapper.indexOf('\n') + 1
  await writeFile(f.executable, wrapper.slice(0, newline) + `
import { existsSync, writeFileSync } from 'node:fs'
if (process.argv[2] === '-p' && existsSync('hold-usage')) {
  writeFileSync('usage-pid', String(process.pid))
  setInterval(() => {}, 1000)
} else {
  ${wrapper.slice(newline).trim()}
}
`)
  const hold = join(f.workspace, 'hold-usage')
  const marker = join(f.workspace, 'usage-pid')
  const auth = createAuthExecutor(f.launch)
  try {
    const cached = await auth.usage()
    expect(cached).toMatchObject({ tier })
    await writeFile(hold, '')
    const interrupted = expect(auth.usage(true)).rejects.toMatchObject({ code: 409, message: 'auth_busy' })
    await expect.poll(() => access(marker).then(() => true, () => false)).toBe(true)
    const pid = Number(await readFile(marker, 'utf8'))
    expect(await auth.usage()).toEqual(cached)
    await auth.logout()
    await interrupted
    expect(() => process.kill(pid, 0)).toThrow()
    await unlink(hold)
    await expect(auth.usage()).rejects.toMatchObject({ code: 409, message: 'agy_signed_out' })
  } finally {
    await auth.close()
    await f.cleanup()
  }
}, 15_000)

test('usage handles missing tiers, large socket replies, malformed output, overflow, and timeout', async () => {
  const f = await fixture()
  const modePath = join(f.workspace, 'mode')
  await writeFile(f.executable, `#!${process.execPath}
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

if (process.argv[2] === '-p') {
  const mode = readFileSync('mode', 'utf8')
  if (mode === 'timeout') setInterval(() => {}, 1000)
  else if (mode === 'overflow') process.stdout.write('x'.repeat(64 * 1024))
  else if (mode === 'malformed') process.stdout.write('{')
  else {
    const data = { groups: [{ name: 'Model Group', description: '模'.repeat(7000), buckets: [
      { id: 'other', name: 'Other quota', window: 'monthly', remaining_fraction: mode === 'invalid' ? 1.1 : 0.5 },
    ] }] }
    process.stdout.write(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data } }))
  }
} else {
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method } = JSON.parse(line)
    const result = method === 'initialize' ? { protocolVersion: 1 } : { sessionId: 'no-tier' }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
  }
}
`)
  const server = createAuthSocket(createAuthExecutor(f.launch, { operationMs: 1500 }))
  const path = join(f.root, 'auth.sock')
  await listen(server, path)
  const auth = connectAuthSocket(path)
  try {
    for (const mode of ['malformed', 'invalid', 'overflow', 'timeout']) {
      await writeFile(modePath, mode)
      await expect(auth.usage()).rejects.toMatchObject(mode === 'timeout'
        ? { code: 504, message: 'usage_timeout' }
        : { code: 502, message: 'invalid_agy_usage' })
    }
    await writeFile(modePath, 'valid')
    const usage = await auth.usage()
    expect(usage.tier).toBeUndefined()
    expect(usage.groups).toEqual([{
      name: 'Model Group', description: '模'.repeat(7000),
      buckets: [{ id: 'other', name: 'Other quota', window: 'monthly', remainingFraction: 0.5 }],
    }])
  } finally {
    await auth.close()
    await server.close()
    await f.cleanup()
  }
}, 15_000)

async function unusedPort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  const closed = once(server, 'close')
  server.close()
  await closed
  if (!address || typeof address === 'string') throw new Error('No test port')
  return address.port
}

function request(url: string, path: string, token?: string, method = 'GET', body?: object) {
  return fetch(url + '/api/' + path, {
    method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(5000),
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
  })
}

test.each(['direct', 'socket', 'missing-socket'])('GET /api/agy/usage via %s authorizes active devices and returns a clean result', { timeout: 15_000 }, async (transport) => {
  const f = await fixture()
  const socket = transport === 'socket' ? createAuthSocket(createAuthExecutor(f.launch)) : undefined
  const path = join(f.root, 'auth.sock')
  if (socket) await listen(socket, path)
  const port = await unusedPort()
  const opsUrl = 'http://127.0.0.1:' + port
  const opsToken = 'usage-test-operator'
  const gateway = await startIsolatedServer(f, 'http://127.0.0.1:9', {
    ops: { port, token: opsToken, publicOrigin: 'https://usage.test' },
    auth: { directory: f.directory, state: 'signed_in', socket: transport === 'direct' ? undefined : path },
  })
  try {
    async function redeem(role: 'owner' | 'device') {
      const invite = await request(opsUrl, 'pairing/create', opsToken, 'POST', { role })
      expect(invite.status).toBe(201)
      const { code } = pairingCreateResponseSchema.parse(await invite.json())
      const response = await request(gateway.url, 'pairing/redeem', undefined, 'POST', { code, deviceName: role })
      expect(response.status).toBe(201)
      return pairingRedeemResponseSchema.parse(await response.json())
    }

    const device = await redeem('device')
    const owner = await redeem('owner')
    const get = (token?: string, refresh = false) => request(gateway.url, 'agy/usage' + (refresh ? '?refresh=1' : ''), token)
    expect((await get()).status).toBe(401)
    expect((await get(gateway.authToken)).status).toBe(403)
    const result = await get(device.bearerToken)
    if (transport === 'missing-socket') {
      expect(result.status).toBe(503)
      expect(await result.json()).toEqual({ error: 'executor_unavailable' })
      return
    }
    expect(result.status).toBe(200)
    expect(result.headers.get('cache-control')).toBe('no-store')
    const first = agyUsageResponseSchema.parse(await result.json())
    expect(first.tier).toEqual(tier)
    expect(await (await get(owner.bearerToken)).json()).toEqual(first)
    const refreshed = agyUsageResponseSchema.parse(await (await get(device.bearerToken, true)).json())
    expect(refreshed.fetchedAtMs).toBeGreaterThan(first.fetchedAtMs)
    expect((await request(gateway.url, 'agy/auth/logout', owner.bearerToken, 'POST', {})).status).toBe(204)
    const loggedOut = await get(device.bearerToken)
    expect(loggedOut.status).toBe(409)
    expect(await loggedOut.json()).toEqual({ error: 'agy_signed_out' })
    expect((await request(gateway.url, 'devices/' + device.deviceId, owner.bearerToken, 'DELETE')).status).toBe(204)
    expect((await get(device.bearerToken)).status).toBe(401)
  } finally {
    await gateway.stop()
    await socket?.close()
    await f.cleanup()
  }
})

test('startup prewarms usage and refreshes every five minutes while idle, then stops on logout and close', async () => {
  vi.useFakeTimers()
  let signedIn = true
  const usage = vi.fn(async () => ({ fetchedAtMs: Date.now(), groups: [] }))
  const executor = vi.spyOn(authExecutors, 'createAuthExecutor').mockReturnValue({
    status: async () => ({ state: signedIn ? 'signed_in' : 'signed_out', canLogout: signedIn }),
    usage, logout: async () => { signedIn = false },
    close: vi.fn(async () => {}),
    start: vi.fn(), complete: vi.fn(), cancel: vi.fn(),
  })
  const budget = createMemoryBudget({ probe: () => ({ hostMemAvailable: Infinity, cgroupAvailable: Infinity }) })
  let releaseMaintenance: (() => void) | undefined
  const auth = createAgyAuth({ direct: true }, { executable: 'agy', cwd: '.', args: ['acp'] }, true, {
    async preemptMaintenance() { await Promise.resolve(); releaseMaintenance?.() },
    active: () => true, budget, wake() {}, onConfig() {}, async reset() {},
  })
  try {
    await auth.probeConfig()
    await vi.advanceTimersByTimeAsync(0)
    expect(usage.mock.calls).toEqual([[true]])
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1)
    expect(usage).toHaveBeenCalledTimes(1)
    const release = budget.reserveWorker()!
    await vi.advanceTimersByTimeAsync(1)
    expect(usage).toHaveBeenCalledTimes(1)
    release()
    await vi.advanceTimersByTimeAsync(5000)
    expect(usage.mock.calls).toEqual([[true], [true]])

    releaseMaintenance = budget.reserveBackgroundWorker(false)
    expect(releaseMaintenance).toBeTypeOf('function')
    expect(budget.reserveExclusive()).toBeUndefined()
    await auth.logout({ id: 'fixture-owner', role: 'owner', kind: 'device', name: 'Fixture owner' })
    await vi.advanceTimersByTimeAsync(2 * 5 * 60_000)
    expect(usage).toHaveBeenCalledTimes(2)
    signedIn = true
    await auth.probeConfig()
    await vi.advanceTimersByTimeAsync(0)
    expect(usage).toHaveBeenCalledTimes(3)
    await auth.close()
    await vi.advanceTimersByTimeAsync(2 * 5 * 60_000)
    expect(usage).toHaveBeenCalledTimes(3)
  } finally {
    await auth.close()
    executor.mockRestore()
    vi.useRealTimers()
  }
})
