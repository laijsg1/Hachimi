import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { expect, test, vi } from 'vitest'
import { connectAuthSocket, createAuthSocket } from '../src/acp/auth-socket.ts'
import { createAuthExecutor } from '../src/acp/auth-executor.ts'
import { scanAuthorizationUrl } from '../src/acp/auth-code.ts'
import { createExecutorServer } from '../src/acp/executor-server.ts'
import { scopedWorkerArgs } from '../src/acp/scoped-executor.ts'
import { agyAcpArgs } from '../src/acp/process-launcher.ts'
import { createIsolation } from '../../../tools/hachimi-ctl/src/isolated-process.ts'

async function fixture(delay?: number) {
  const isolation = await createIsolation()
  const authDir = join(isolation.root, 'agy-auth')
  const launch = {
    cwd: isolation.workspace, executable: isolation.executable, args: agyAcpArgs,
    environment: {
      ...isolation.environment, FAKE_AGY_AUTH_DIR: authDir, FAKE_AGY_AUTH_STATE: 'signed_out',
      FAKE_AGY_AUTH_DELAY_MS: delay === undefined ? undefined : String(delay), FAKE_AGY_LOGIN_FRAGMENTED: '1',
    },
  }
  return { ...isolation, launch, authDir }
}

test('local browser login reports provider state and keeps attempt details owner-bound, then logs out', { timeout: 12_000 }, async () => {
  const f = await fixture(250)
  const auth = createAuthExecutor(f.launch)
  try {
    expect(await auth.status('owner')).toMatchObject({ state: 'signed_out', version: '1.0.0', canLogout: true })
    const start = await auth.start('browser', 'owner')
    expect(start.phase).toBe('awaiting_browser')
    const hidden = await auth.status('other', false)
    expect(hidden.busy).toBe(true)
    expect(hidden.attempt).toBeUndefined()
    await expect(auth.start('code', 'other')).rejects.toMatchObject({ code: 409 })
    await expect(auth.cancel(start.id, 'other')).rejects.toMatchObject({ code: 404 })
    await expect.poll(async () => (await auth.status('owner', false)).attempt?.phase).toBe('succeeded')
    expect(await auth.status('owner')).toMatchObject({
      state: 'signed_in', canLogout: true, revision: expect.any(String),
      config: { model: 'gemini-4-hydrogen', thoughtLevel: 'medium', providerVersion: '1.0.0' },
    })
    await auth.logout()
    expect(await auth.status('owner')).toMatchObject({ state: 'signed_out' })
    expect(await readFile(join(f.authDir, 'state'), 'utf8')).toBe('signed_out')
  } finally {
    await auth.close()
    await f.cleanup()
  }
})

test('auth.sock allows a cold-start session probe to complete after six seconds', { timeout: 12_000 }, async () => {
  const f = await fixture()
  await writeFile(f.executable, `#!${process.execPath}
import { createInterface } from 'node:readline'
import { setTimeout } from 'node:timers/promises'

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line)
  let result
  if (method === 'initialize') {
    result = { protocolVersion: 1, agentInfo: { name: 'fake-agy', version: '1.5.18' }, agentCapabilities: { auth: { logout: {} } } }
  } else if (method === 'session/new') {
    await setTimeout(6000)
    result = { sessionId: 'cold-start', configOptions: [{
      type: 'select', id: 'effort', name: 'Effort', currentValue: 'medium',
      options: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
    }] }
  } else {
    process.exit(1)
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
}
`)
  const server = createAuthSocket(createAuthExecutor(f.launch))
  const path = join(f.root, 'auth.sock')
  server.server.listen(path)
  await once(server.server, 'listening')
  const auth = connectAuthSocket(path)
  try {
    expect(await auth.status('owner')).toMatchObject({
      state: 'signed_in', canLogout: true, version: '1.5.18',
      config: { thoughtLevel: 'medium', thoughtLevelConfig: { configId: 'effort' } },
    })
  } finally {
    await auth.close()
    await server.close()
    await f.cleanup()
  }
})

test('remote code login parses fragmented output and validates callback origin, path, and state before writing once', { timeout: 12_000 }, async () => {
  const f = await fixture()
  const server = createAuthSocket(createAuthExecutor(f.launch))
  const path = join(f.root, 'auth.sock')
  server.server.listen(path)
  await once(server.server, 'listening')
  const auth = connectAuthSocket(path)
  try {
    expect(await auth.status('owner')).toMatchObject({ state: 'signed_out', canLogout: true })
    const start = await auth.start('code', 'owner')
    expect(start).toMatchObject({ phase: 'awaiting_code', authorizationUrl: expect.stringContaining('state=fake-state-123') })
    expect((await auth.status('stranger')).attempt).toBeUndefined()
    for (const callback of [
      'https://hostile.example/oauth-callback?code=test&state=fake-state-123',
      'https://antigravity.google/wrong?code=test&state=fake-state-123',
      'https://antigravity.google/oauth-callback?state=fake-state-123',
      'https://antigravity.google/oauth-callback?code=test&state=wrong',
      'https://antigravity.google/oauth-callback?code=test&state=fake-state-123&state=fake-state-123',
      'https://user@antigravity.google/oauth-callback?code=test&state=fake-state-123',
    ]) await expect(auth.complete(start.id, callback, 'owner')).rejects.toMatchObject({ code: 400 })
    await expect(auth.complete(start.id, 'valid-code', 'stranger')).rejects.toMatchObject({ code: 404 })
    const callback = 'https://antigravity.google/oauth-callback?code=synthetic&state=fake-state-123'
    const completions = await Promise.allSettled([auth.complete(start.id, callback, 'owner'), auth.complete(start.id, callback, 'owner')])
    expect(completions.filter(({ status }) => status === 'fulfilled')).toHaveLength(1)
    expect(completions.find(({ status }) => status === 'rejected')).toMatchObject({ reason: { code: 409 } })
    await expect.poll(async () => (await auth.status('owner', false)).attempt?.phase).toBe('succeeded')
    await auth.logout()
    const invalid = await auth.start('code', 'owner')
    await auth.complete(invalid.id, 'invalid-code', 'owner')
    await expect.poll(async () => (await auth.status('owner', false)).attempt).toMatchObject({ phase: 'failed', error: 'login_failed' })
    expect(await auth.status('owner')).toMatchObject({ state: 'signed_out' })
  } finally {
    await auth.close()
    await server.close()
    await f.cleanup()
  }
})

test('incremental scanner accepts an unterminated URL from stderr and refuses wrong OAuth redirect targets', async () => {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const found = Promise.withResolvers<string>()
  const stop = scanAuthorizationUrl(stdout, stderr, found.resolve, () => found.reject(new Error('Unexpected scan limit')))
  stdout.write('https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fexample.com%2Foauth-callback\n')
  stderr.write('https://accounts.google.com/o/oauth2/')
  stderr.write('auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=test')
  try {
    expect(await found.promise).toContain('state=test')
  } finally {
    stop()
    stdout.destroy()
    stderr.destroy()
  }
})

test('cancel and timeout kill pending browser processes and leave the account signed out', { timeout: 12_000 }, async () => {
  const f = await fixture(10_000)
  const marker = join(f.root, 'child.pid')
  const wrapper = await readFile(f.executable, 'utf8')
  const newline = wrapper.indexOf('\n') + 1
  await writeFile(f.executable, wrapper.slice(0, newline)
    + 'import { writeFileSync } from "node:fs"\n'
    + 'writeFileSync(' + JSON.stringify(marker) + ', String(process.pid))\n'
    + wrapper.slice(newline))
  const auth = createAuthExecutor(f.launch, { loginMs: 1500 })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const first = await auth.start('browser', 'owner')
    expect(first.phase).toBe('awaiting_browser')
    const firstPid = Number(await readFile(marker, 'utf8'))
    expect(() => process.kill(firstPid, 0)).not.toThrow()
    await auth.cancel(first.id, 'owner')
    expect(() => process.kill(firstPid, 0)).toThrow()
    await auth.cancel(first.id, 'owner')
    expect((await auth.status('owner', false)).attempt?.phase).toBe('cancelled')
    const second = await auth.start('browser', 'owner')
    expect(second.phase).toBe('awaiting_browser')
    const secondPid = Number(await readFile(marker, 'utf8'))
    expect(() => process.kill(secondPid, 0)).not.toThrow()
    await auth.cancel(first.id, 'owner')
    await vi.advanceTimersByTimeAsync(1500)
    await expect.poll(async () => (await auth.status('owner', false)).attempt?.phase, { timeout: 3000 }).toBe('expired')
    expect(() => process.kill(secondPid, 0)).toThrow()
    expect((await auth.status('owner')).state).toBe('signed_out')
  } finally {
    vi.useRealTimers()
    await auth.close()
    await f.cleanup()
  }
})

test('missing executable is unavailable with no logout capability', async () => {
  const auth = createAuthExecutor({ cwd: process.cwd(), executable: '/nonexistent/hachimi-agy-test', args: agyAcpArgs })
  try {
    expect(await auth.status()).toMatchObject({ state: 'unavailable', canLogout: false })
  } finally {
    await auth.close()
  }
})

async function readUntilClose(path: string, input: string) {
  const socket = createConnection({ path })
  let output = ''
  socket.on('data', (chunk: Buffer) => { output += chunk.toString() })
  socket.on('error', () => socket.destroy())
  await once(socket, 'connect')
  socket.write(input)
  await new Promise<void>((resolve) => socket.once('close', () => resolve()))
  return output
}

test('auth.sock closes oversized, multiple-frame, and non-strict requests without dispatching', async () => {
  const f = await fixture()
  const executor = createAuthExecutor(f.launch)
  const transport = createAuthSocket(executor)
  const path = join(f.root, 'auth.sock')
  transport.server.listen(path)
  await once(transport.server, 'listening')
  const request = JSON.stringify({ v: 1, id: 'a', method: 'start_login', params: { principalId: 'owner', mode: 'browser' } })
  try {
    expect(await readUntilClose(path, request + '\n' + request + '\n')).toBe('')
    expect(await readUntilClose(path, 'x'.repeat(64 * 1024) + '\n')).toBe('')
    expect(await readUntilClose(path, request.replace('"v":1', '"v":1,"extra":true') + '\n')).toBe('')
    expect((await executor.status('owner', false)).attempt).toBeUndefined()
  } finally {
    await transport.close()
    await f.cleanup()
  }
})

test('auth.sock closes a ninth connection and expires incomplete frames', async () => {
  const f = await fixture()
  const executor = createAuthExecutor(f.launch)
  const transport = createAuthSocket(executor)
  const path = join(f.root, 'auth.sock')
  transport.server.listen(path)
  await once(transport.server, 'listening')
  const sockets: ReturnType<typeof createConnection>[] = []
  try {
    const expiry = []
    for (let i = 0; i < 8; i++) {
      const accepted = once(transport.server, 'connection')
      const socket = createConnection({ path })
      socket.on('error', () => socket.destroy())
      sockets.push(socket)
      expiry.push(new Promise<void>((resolve) => socket.once('close', () => resolve())))
      await Promise.all([accepted, once(socket, 'connect')])
      socket.write('{')
    }
    expect(await readUntilClose(path, '')).toBe('')
    expect(sockets.every((socket) => !socket.destroyed)).toBe(true)
    await Promise.all(expiry)
    expect((await executor.status('owner', false)).attempt).toBeUndefined()
  } finally {
    for (const socket of sockets) socket.destroy()
    await transport.close()
    await f.cleanup()
  }
})

test.each([false, true])('worker and scoped sockets block authenticate and logout, scoped=%s', async (scoped) => {
  const f = await fixture()
  await mkdir(join(f.workspace, 'reports'))
  const server = createExecutorServer({ ...f.launch, args: scoped ? scopedWorkerArgs : agyAcpArgs }, scoped)
  const path = join(f.root, 'worker.sock')
  server.server.listen(path)
  await once(server.server, 'listening')
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  try {
    for (const method of ['authenticate', 'logout']) {
      const socket = createConnection({ path })
      socket.on('error', () => socket.destroy())
      const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
      expect((await once(socket, 'data'))[0]).toEqual(Buffer.from([1]))
      socket.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {} }) + '\n')
      await closed
    }
    expect(stderr.mock.calls).toEqual([
      ['执行器会话校验失败\n'],
      ['执行器会话校验失败\n'],
    ])
    const auth = createAuthExecutor(f.launch)
    try {
      expect((await auth.status()).state).toBe('signed_out')
    } finally {
      await auth.close()
    }
  } finally {
    stderr.mockRestore()
    const closed = once(server.server, 'close')
    server.close()
    await closed
    await f.cleanup()
  }
})
