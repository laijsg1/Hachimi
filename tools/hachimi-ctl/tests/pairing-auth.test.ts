import { once } from 'node:events'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'
import {
  agyAuthStartResponseSchema, agyAuthStatusResponseSchema, decodePairingBundle, deviceListResponseSchema,
  pairingCreateResponseSchema, pairingRedeemResponseSchema, primaryMessageResponseSchema, primaryTasksResponseSchema,
  v2CapabilitiesSchema, wsTicketSchema,
} from '@hachimi/protocol'
import { expect, test } from 'vitest'
import { WebSocket } from 'ws'
import { createAuthExecutor } from '../../../apps/server/src/acp/auth-executor.ts'
import { createAuthSocket } from '../../../apps/server/src/acp/auth-socket.ts'
import { createExecutorServer } from '../../../apps/server/src/acp/executor-server.ts'
import { scopedWorkerArgs } from '../../../apps/server/src/acp/scoped-executor.ts'
import { createIsolation, startIsolatedServer } from '../src/isolated-process.ts'
import { launchWithPortRetry } from '../src/port-retry.ts'
import { chunk, gate } from './support/workbench.ts'

const apnsUrl = 'http://127.0.0.1:9'
const publicOrigin = 'https://private-pair.example.com'
const createPath = '/api/pairing/create'
const redeemPath = '/api/pairing/redeem'
const authPath = '/api/agy/auth'
type Instance = Awaited<ReturnType<typeof startIsolatedServer>>

function request(base: string, path: string, method: string, token?: string, body?: unknown, origin?: string) {
  return fetch(base + path, {
    method, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(7000),
    headers: {
      ...(body !== undefined && { 'content-type': 'application/json' }), ...(token && { authorization: 'Bearer ' + token }),
      ...(origin && { origin }),
    },
  })
}

test('isolated VPS ops pairing produces a device bearer that can be revoked while a WebSocket is open', async () => {
  const isolation = await createIsolation()
  const opsToken = 'isolated-ops-token'
  let gateway: Instance | undefined
  let socket: WebSocket | undefined
  try {
    const { port, opsUrl, gateway: started } = await launchWithPortRetry(async ({ allocatePort, captureOutput }) => {
      const nextPort = await allocatePort()
      const nextOpsUrl = 'http://127.0.0.1:' + nextPort
      const nextGateway = await startIsolatedServer(isolation, apnsUrl, {
        ops: { port: nextPort, token: opsToken, publicOrigin },
        onOutput: captureOutput,
      })
      gateway = nextGateway
      return { port: nextPort, opsUrl: nextOpsUrl, gateway: nextGateway }
    }, {
      cleanupAttempt: async () => {
        await gateway?.stop()
        gateway = undefined
      },
    })
    for (const token of [undefined, opsToken, started.authToken]) {
      expect((await request(started.url, createPath, 'POST', token, {}, publicOrigin)).status).toBe(404)
    }
    expect((await request(opsUrl, '/health', 'GET', opsToken)).status).toBe(404)
    expect((await request(opsUrl, createPath, 'POST', started.authToken, {})).status).toBe(401)
    expect((await request(opsUrl, createPath, 'POST', opsToken, {}, publicOrigin)).status).toBe(403)
    const badHost = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(opsUrl + createPath, {
        method: 'POST', headers: { host: 'localhost:' + port, authorization: 'Bearer ' + opsToken },
      }, (response) => {
        response.resume()
        resolve(response.statusCode)
      })
      req.on('error', reject).end()
    })
    expect(badHost).toBe(403)
    const response = await request(opsUrl, createPath, 'POST', opsToken, { label: 'VPS' })
    expect(response.status).toBe(201)
    const invitation = pairingCreateResponseSchema.parse(await response.json())
    expect(decodePairingBundle(invitation.pairing)).toEqual({ v: 1, url: publicOrigin, code: invitation.code, label: 'VPS' })
    const redeemed = await request(started.url, redeemPath, 'POST', undefined, { code: invitation.code, deviceName: 'Phone' }, publicOrigin)
    expect(redeemed.status).toBe(201)
    const { deviceId, bearerToken } = pairingRedeemResponseSchema.parse(await redeemed.json())
    const capabilities = await request(started.url, '/api/v2/capabilities', 'GET', bearerToken)
    expect(capabilities.status).toBe(200)
    expect(v2CapabilitiesSchema.parse(await capabilities.json()).protocolVersions).toEqual([1, 2])
    const devices = await request(started.url, '/api/devices', 'GET', bearerToken)
    expect(deviceListResponseSchema.parse(await devices.json()).devices).toMatchObject([{ id: deviceId, current: true }])
    const grant = async () => wsTicketSchema.parse(await (await request(started.url, '/api/ws-ticket', 'POST', bearerToken)).json()).ticket
    const socketUrl = (ticket: string) => started.url.replace(/^http:/u, 'ws:') + '/ws?appState=active&ticket=' + ticket
    socket = new WebSocket(socketUrl(await grant()))
    await once(socket, 'open')
    const staleUrl = socketUrl(await grant())
    const closed = once(socket, 'close')
    expect((await request(started.url, '/api/devices/' + deviceId, 'DELETE', started.authToken)).status).toBe(204)
    await closed
    expect((await request(started.url, '/api/devices', 'GET', bearerToken)).status).toBe(401)
    const stale = new WebSocket(staleUrl)
    await expect(once(stale, 'open')).rejects.toThrow('401')
  } finally {
    socket?.terminate()
    await gateway?.stop()
    await isolation.cleanup()
  }
})

async function authStatus(gateway: Instance, token = gateway.authToken) {
  return agyAuthStatusResponseSchema.parse(await (await request(gateway.url, authPath + '/status', 'GET', token)).json())
}

async function startLogin(gateway: Instance, mode: 'browser' | 'code', token = gateway.authToken) {
  const result = await request(gateway.url, authPath + '/login/start', 'POST', token, { mode })
  expect(result.status).toBe(201)
  return agyAuthStartResponseSchema.parse(await result.json())
}

async function sendTask(gateway: Instance, localId: string) {
  const response = await request(gateway.url, '/api/primary/messages', 'POST', gateway.authToken, { localId, text: 'Run ' + localId })
  expect(response.status).toBe(200)
  const task = primaryMessageResponseSchema.parse(await response.json()).turn
  if (!task) throw new Error('Missing task')
  return task.id
}

async function workerStatus(gateway: Instance, id: string) {
  const response = await request(gateway.url, '/api/primary/tasks?limit=100', 'GET', gateway.authToken)
  const { tasks } = primaryTasksResponseSchema.parse(await response.json())
  return tasks.find((task) => task.parentTurnId === id && task.source === 'worker')?.executionStatus
}

test('real auth.sock supports browser and code login, blocks logout on active slots, and refreshes scoped workers', async () => {
  const isolation = await createIsolation()
  const authPathname = join(isolation.root, 'auth.sock')
  const directory = join(isolation.root, 'auth-data')
  const scenarioPath = join(isolation.root, 'scenario.json')
  const dumpPath = join(isolation.root, 'prompts')
  let auth: ReturnType<typeof createAuthSocket> | undefined
  let worker: ReturnType<typeof createExecutorServer> | undefined
  let gateway: Instance | undefined
  const output: string[] = []
  try {
    await mkdir(join(isolation.workspace, 'reports'))
    await writeFile(scenarioPath, JSON.stringify({ steps: [gate('in-workbench'), chunk('Worker completed')] }))
    const launch = {
      executable: isolation.executable, cwd: isolation.workspace, args: scopedWorkerArgs,
      environment: {
        ...isolation.environment, FAKE_AGY_AUTH_DIR: directory, FAKE_AGY_AUTH_STATE: 'signed_out',
        FAKE_AGY_LOGIN_FRAGMENTED: '1', FAKE_AGY_AUTH_DELAY_MS: '500',
      },
    }
    auth = createAuthSocket(createAuthExecutor(launch))
    auth.server.listen(authPathname)
    await once(auth.server, 'listening')
    const started = await launchWithPortRetry(async ({ attempt, allocatePort, captureOutput }) => {
      const nextBrokerPort = await allocatePort()
      const nextWorkerPathname = join(isolation.root, `workbench-${attempt}.sock`)
      const nextWorker = createExecutorServer(
        { ...launch, fakeAgy: { scenarioPath, dumpPath, gateDir: isolation.gateDir } },
        true,
        nextBrokerPort,
      )
      worker = nextWorker
      nextWorker.server.listen(nextWorkerPathname)
      await once(nextWorker.server, 'listening')
      const nextGateway = await startIsolatedServer(isolation, apnsUrl, {
        brokerPort: nextBrokerPort,
        auth: { directory, socket: authPathname, workerSocket: nextWorkerPathname },
        onOutput: captureOutput,
      })
      gateway = nextGateway
      return { brokerPort: nextBrokerPort, workerPathname: nextWorkerPathname, worker: nextWorker, gateway: nextGateway }
    }, {
      cleanupAttempt: async () => {
        await gateway?.stop()
        gateway = undefined
        if (worker) {
          const closed = once(worker.server, 'close')
          worker.close()
          await closed
          worker = undefined
        }
      },
    })
    const { brokerPort, workerPathname } = started
    expect(await authStatus(gateway!)).toMatchObject({ state: 'signed_out', modes: ['code'], canManage: true, canLogout: true })
    expect((await request(gateway!.url, authPath + '/login/start', 'POST', gateway!.authToken, { mode: 'browser' })).status).toBe(400)
    await gateway!.stop()
    const running = await startIsolatedServer(isolation, apnsUrl, {
      brokerPort, auth: { directory, socket: authPathname, workerSocket: workerPathname, modes: 'browser,code' },
      onOutput: (entry) => output.push(entry),
    })
    gateway = running
    expect((await startLogin(running, 'browser')).phase).toBe('awaiting_browser')
    await expect.poll(async () => (await authStatus(running)).attempt?.phase, { timeout: 5000 }).toBe('succeeded')
    const capabilities = await request(running.url, '/api/workbench/capabilities', 'GET', running.authToken)
    expect(await capabilities.json()).toMatchObject({
      modelConfig: { currentValue: 'gemini-4-hydrogen' }, thoughtLevelConfig: { currentValue: 'medium' },
    })
    const config = () => request(running.url, '/api/primary/config', 'GET', running.authToken).then((response) => response.json())
    expect(await config()).toMatchObject({ model: 'gemini-4-hydrogen', thoughtLevel: 'medium', providerVersion: '1.0.0' })
    expect((await request(running.url, '/api/primary/config', 'PATCH', running.authToken, {
      model: 'gemini-3.8-flash', thoughtLevel: 'high',
    })).status).toBe(200)
    expect((await authStatus(running)).state).toBe('signed_in')
    expect(await config()).toMatchObject({ model: 'gemini-3.8-flash', thoughtLevel: 'high' })
    const first = await sendTask(running, 'after-browser')
    const reached = join(isolation.gateDir, 'in-workbench.reached')
    await expect.poll(() => access(reached).then(() => true, () => false), { timeout: 5000 }).toBe(true)
    const logout = () => request(running.url, authPath + '/logout', 'POST', running.authToken, {})
    const blocked = await logout()
    expect(blocked.status).toBe(409)
    expect(await blocked.json()).toEqual({ error: 'worker_busy' })
    await writeFile(join(isolation.gateDir, 'in-workbench.release'), '')
    await expect.poll(() => workerStatus(running, first), { timeout: 5000 }).toBe('completed')
    expect((await logout()).status).toBe(204)
    expect((await authStatus(running)).state).toBe('signed_out')
    const code = await startLogin(running, 'code')
    expect(code).toMatchObject({ phase: 'awaiting_code', authorizationUrl: expect.stringContaining('state=fake-state-123') })
    const completion = await request(running.url, authPath + '/login/complete', 'POST', running.authToken, {
      attemptId: code.attemptId, code: 'synthetic-code-canary',
    })
    expect(completion.status).toBe(202)
    await expect.poll(async () => (await authStatus(running)).attempt?.phase, { timeout: 5000 }).toBe('succeeded')
    const second = await sendTask(running, 'after-code')
    await expect.poll(() => workerStatus(running, second), { timeout: 5000 }).toBe('completed')
    const prompts = (await readFile(dumpPath + '.prompts', 'utf8')).trim().split('\n')
      .map((entry) => JSON.parse(entry) as { pid: number; cwd: string })
    expect(prompts).toHaveLength(2)
    expect(prompts[0]?.pid).not.toBe(prompts[1]?.pid)
    expect(prompts.every(({ cwd }) => cwd.startsWith(join(isolation.workspace, 'reports') + '/'))).toBe(true)
    expect(output.join('')).not.toMatch(/accounts\.google\.com|synthetic-code-canary/)
  } finally {
    await gateway?.stop()
    const workerClosed = worker ? once(worker.server, 'close') : Promise.resolve()
    worker?.close()
    await Promise.all([auth?.close(), workerClosed])
    await isolation.cleanup()
  }
}, 20_000)

test('Local Mode pairs an owner over LAN, cancels their attempt on revocation, and runs primary work after direct login', async () => {
  const isolation = await createIsolation()
  const directory = join(isolation.root, 'auth-data')
  const gateway = await startIsolatedServer(isolation, apnsUrl, { localMode: true, auth: { directory } })
  try {
    const pair = async (role: 'owner' | 'device') => {
      const invitation = await request(gateway.url, createPath, 'POST', gateway.authToken, {
        url: 'http://192.168.0.10:8787', role,
      }, 'tauri://localhost')
      expect(invitation.status).toBe(201)
      const bundle = pairingCreateResponseSchema.parse(await invitation.json())
      expect(decodePairingBundle(bundle.pairing).url).toBe('http://192.168.0.10:8787')
      const redeem = await request(gateway.url, redeemPath, 'POST', undefined, {
        code: bundle.code, deviceName: 'Local ' + role,
      }, 'capacitor://localhost')
      return pairingRedeemResponseSchema.parse(await redeem.json())
    }
    const owner = await pair('owner')
    const device = await pair('device')
    const first = await sendTask(gateway, 'signed-out')
    await expect.poll(() => workerStatus(gateway, first), { timeout: 5000 }).toBe('failed')
    const attempt = await startLogin(gateway, 'code', owner.bearerToken)
    expect(attempt.phase).toBe('awaiting_code')
    expect(await authStatus(gateway, device.bearerToken)).toMatchObject({ busy: true, canManage: false, canLogout: false })
    expect((await authStatus(gateway, device.bearerToken)).attempt).toBeUndefined()
    expect((await authStatus(gateway)).attempt).toBeUndefined()
    for (const [path, body] of [
      ['/login/start', { mode: 'code' }], ['/login/complete', { attemptId: attempt.attemptId, code: 'unused' }],
      ['/login/cancel', { attemptId: attempt.attemptId }], ['/logout', {}],
    ] as const) {
      expect((await request(gateway.url, authPath + path, 'POST', device.bearerToken, body)).status).toBe(403)
    }
    expect((await request(gateway.url, '/api/devices/' + owner.deviceId, 'DELETE', gateway.authToken)).status).toBe(204)
    expect((await authStatus(gateway)).busy).toBeUndefined()
    expect((await request(gateway.url, authPath + '/status', 'GET', owner.bearerToken)).status).toBe(401)
    await startLogin(gateway, 'browser')
    await expect.poll(async () => (await authStatus(gateway)).state, { timeout: 5000 }).toBe('signed_in')
    const second = await sendTask(gateway, 'signed-in')
    await expect.poll(() => workerStatus(gateway, second), { timeout: 5000 }).toBe('completed')
    expect((await request(gateway.url, '/api/devices/' + device.deviceId, 'DELETE', device.bearerToken)).status).toBe(204)
  } finally {
    await gateway.stop()
    await isolation.cleanup()
  }
}, 15_000)
