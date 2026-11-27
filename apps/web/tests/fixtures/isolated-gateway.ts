import { once } from 'node:events'
import { access, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test as base } from '@playwright/test'
import type { Locator, Page, TestInfo } from '@playwright/test'
import { pairingCreateResponseSchema, pairingOriginSchema } from '@hachimi/protocol'
import type { LocalGatewayInfo } from '../../src/framework/native/desktop-runtime.ts'
import type { IsolatedServerOptions } from '../../../../tools/hachimi-ctl/src/isolated-process.ts'
import { createIsolation, startIsolatedServer } from '../../../../tools/hachimi-ctl/src/isolated-process.ts'
import { startPlaywrightMcpFixture, submittedPixel } from '../../../../tools/hachimi-ctl/tests/support/playwright-mcp.ts'
import { startRfbScreen } from '../../../../tools/hachimi-ctl/tests/support/rfb-screen.ts'

type Server = Awaited<ReturnType<typeof startIsolatedServer>>
type GatewayOptions = {
  scenario: string
  desktopEnabled: boolean
  desktopBrowser: boolean
  workerSlots: number
  heartbeat?: IsolatedServerOptions['heartbeat']
  opsPort?: number
  localMode: boolean
  allowLan: boolean
  agyAuthState?: NonNullable<IsolatedServerOptions['auth']>['state']
  agyAuthModes?: string
  agyAuthDir?: string
}

const legacyToken = 'playwright-isolated-dot-token'

export async function freePort() {
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const address = listener.address()
  const closed = once(listener, 'close')
  listener.close()
  await closed
  if (!address || typeof address === 'string') throw new Error('测试端口不可用')
  return address.port
}

function lanOrigin(port: number) {
  return Object.values(networkInterfaces()).flatMap((entries) => entries ?? [])
    .filter(({ family, internal }) => family === 'IPv4' && !internal)
    .map(({ address }) => 'http://' + address + ':' + port)
    .find((origin) => pairingOriginSchema.safeParse(origin).success) ?? 'http://127.0.0.1:' + port
}

function setupGateway(isolation: Awaited<ReturnType<typeof createIsolation>>, options: GatewayOptions, output: string[]) {
  const scenarioPath = fileURLToPath(new URL(
    '../../../../tools/hachimi-ctl/fixtures/' + options.scenario + '.json', import.meta.url,
  ))
  const dumpPath = join(isolation.root, 'fake-agy.json')
  const opsToken = 'playwright-isolated-ops-token'
  let server: Server | undefined
  let screen: Awaited<ReturnType<typeof startRfbScreen>> | undefined
  let browserMcp: Awaited<ReturnType<typeof startPlaywrightMcpFixture>> | undefined
  let ops: IsolatedServerOptions['ops']
  let allowLan = options.allowLan

  function current() {
    if (!server) throw new Error('测试网关未启动')
    return server
  }

  function start(port?: number) {
    const { localMode, workerSlots, heartbeat, agyAuthState, agyAuthModes, agyAuthDir } = options
    return startIsolatedServer(isolation, 'http://127.0.0.1:9000', {
      authToken: localMode ? undefined : legacyToken, port, vncPort: screen?.port, desktopMcpUrl: browserMcp?.url, workerSlots, heartbeat,
      fakeAgy: { scenarioPath, dumpPath }, localMode, allowLan, ops,
      auth: agyAuthState || agyAuthModes || agyAuthDir ? {
        directory: agyAuthDir ?? join(isolation.root, 'agy-auth'), state: agyAuthState, modes: agyAuthModes,
        delayMs: 500,
      } : undefined,
      onOutput: (chunk) => { output.push(chunk) },
    })
  }

  async function stop() {
    await server?.stop('SIGTERM', 2000)
    server = undefined
  }

  function request(url: string, token: string, path: string, options?: { method: string; body?: object }) {
    return fetch(url + '/api/' + path, {
      method: options?.method,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: options?.body && JSON.stringify(options.body),
      signal: AbortSignal.timeout(5000),
    })
  }

  return {
    async launch() {
      if (options.desktopEnabled) screen = await startRfbScreen()
      if (options.desktopBrowser) browserMcp = await startPlaywrightMcpFixture({
        onCall({ name }) { if (name === 'browser_click') screen?.paint(submittedPixel) },
      })
      let port: number | undefined
      if (options.opsPort !== undefined) {
        port = await freePort()
        ops = { port: options.opsPort || await freePort(), token: opsToken, publicOrigin: 'http://127.0.0.1:' + port }
      }
      server = await start(port)
    },
    async dispose() {
      try { await stop() }
      finally { await Promise.all([screen?.close(), browserMcp?.close()]) }
    },
    get url() { return current().url },
    get authToken() { return current().authToken },
    get database() { return isolation.database },
    get workspace() { return isolation.workspace },
    get browserMcp() {
      if (!browserMcp) throw new Error('测试网关未配置浏览器 MCP')
      return browserMcp
    },
    get screen() {
      if (!screen) throw new Error('测试网关未配置云电脑')
      return screen
    },
    async restart() {
      const previous = current()
      await previous.stop('SIGKILL')
      server = await start(previous.port)
    },
    async startLocalGateway(nextAllowLan: boolean): Promise<LocalGatewayInfo> {
      if (!options.localMode) throw new Error('测试网关未配置本机模式')
      if (allowLan !== nextAllowLan) await stop()
      allowLan = nextAllowLan
      server ??= await start()
      const { url, port, authToken } = server
      return {
        origin: url, bearerToken: authToken, port, allowLan, agyPath: isolation.executable,
        lanOrigin: allowLan ? lanOrigin(port) : null, tailscaleOrigin: null, workspaceDir: isolation.workspace,
      }
    },
    stopLocalGateway: stop,
    async createPairing(body: { label: string; role?: 'owner' | 'device' }) {
      if (!ops) throw new Error('测试网关未配置运维监听器')
      const response = await request('http://127.0.0.1:' + ops.port, opsToken, 'pairing/create', { method: 'POST', body })
      expect(response.status).toBe(201)
      return pairingCreateResponseSchema.parse(await response.json())
    },
    async waitForGate(name: string, timeout?: number) {
      const path = join(isolation.gateDir, name + '.reached')
      await expect.poll(() => access(path).then(() => true, () => false), { timeout }).toBe(true)
    },
    release: (name: string) => writeFile(join(isolation.gateDir, name + '.release'), ''),
    request: (path: string, options?: { method: string; body?: object }) => request(current().url, current().authToken, path, options),
    effects: () => readFile(dumpPath + '.effects', 'utf8'),
    setHeartbeatTasks: (text: string) => writeFile(join(isolation.workspace, 'HEARTBEAT.md'), text),
  }
}

export type Gateway = Omit<ReturnType<typeof setupGateway>, 'launch' | 'dispose'>

export async function withIsolatedGateway(overrides: Partial<GatewayOptions>, use: (gateway: Gateway) => Promise<void>, info: TestInfo) {
  const isolation = await createIsolation()
  const options = { scenario: 'dot-composer', desktopEnabled: false, desktopBrowser: false, workerSlots: 1, localMode: false, allowLan: false, ...overrides }
  const output: string[] = []
  const gateway = setupGateway(isolation, options, output)
  try {
    await gateway.launch()
    await use(gateway)
  } finally {
    try { await gateway.dispose() }
    finally {
      await isolation.cleanup()
      await info.attach(options.localMode ? 'local-gateway-output' : 'gateway-output', { body: output.join(''), contentType: 'text/plain' })
    }
  }
}

export const test = base.extend<GatewayOptions & { gateway: Gateway }>({
  scenario: ['dot-composer', { option: true }],
  desktopEnabled: [false, { option: true }],
  desktopBrowser: [false, { option: true }],
  workerSlots: [1, { option: true }],
  heartbeat: [undefined, { option: true }],
  opsPort: [undefined, { option: true }],
  localMode: [false, { option: true }],
  allowLan: [false, { option: true }],
  agyAuthState: [undefined, { option: true }],
  agyAuthModes: [undefined, { option: true }],
  agyAuthDir: [undefined, { option: true }],
  gateway: async ({ scenario, desktopEnabled, desktopBrowser, workerSlots, heartbeat, opsPort, localMode, allowLan, agyAuthState, agyAuthModes, agyAuthDir }, use, info) => {
    await withIsolatedGateway({ scenario, desktopEnabled, desktopBrowser, workerSlots, heartbeat, opsPort, localMode, allowLan, agyAuthState, agyAuthModes, agyAuthDir }, use, info)
  },
})

export async function openManualConnection(settings: Locator) {
  await settings.getByText('高级：手动输入地址与密钥', { exact: true }).click()
}

export async function openDot(page: Page, gatewayUrl: string) {
  await page.goto('/')
  await page.getByRole('button', { name: 'Hachimi，设置与管理，未配置' }).click()
  const settings = page.getByRole('dialog', { name: '通用', exact: true })
  await openManualConnection(settings)
  await settings.getByLabel('网关地址').fill(gatewayUrl)
  await settings.getByLabel('Bearer Token').fill(legacyToken)
  await settings.getByRole('button', { name: '保存并连接' }).click()
  await waitForConnected(page)
}

export function waitForConnected(page: Page) {
  return expect(page.getByRole('button', { name: 'Hachimi，设置与管理，已连接' })).toBeVisible()
}

export async function navigate(page: Page, label: string) {
  await page.getByRole('button', { name: /^Hachimi，设置与管理/ }).click()
  if (label !== '通用') await page.getByRole('navigation', { name: '管理分类' }).getByRole('button', { name: label, exact: true }).click()
}
