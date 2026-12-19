import { once } from 'node:events'
import { access, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test as base } from '@playwright/test'
import type { Locator, Page, TestInfo } from '@playwright/test'
import { pairingCreateResponseSchema, pairingOriginSchema, pairingRedeemResponseSchema } from '@hachimi/protocol'
import type { LocalGatewayInfo } from '../../src/framework/native/desktop-runtime.ts'
import type { IsolatedServerOptions } from '../../../../tools/hachimi-ctl/src/isolated-process.ts'
import { createIsolation, runIsolatedCommand, startIsolatedServer } from '../../../../tools/hachimi-ctl/src/isolated-process.ts'
import { appsGateway } from '../../../../tools/hachimi-ctl/tests/support/apps-gateway.ts'
import { startPlaywrightMcpFixture, submittedPixel } from '../../../../tools/hachimi-ctl/tests/support/playwright-mcp.ts'
import { freePort, launchWithPortRetry } from '../../../../tools/hachimi-ctl/src/port-retry.ts'
import { fixtureDesktopControl } from './desktop-control.ts'
import { startRfbScreen } from '../../../../tools/hachimi-ctl/tests/support/rfb-screen.ts'

export { freePort }

type Server = Awaited<ReturnType<typeof startIsolatedServer>>
type GatewayOptions = {
  scenario: string
  scenarioPathOverride?: string
  desktopEnabled: boolean
  desktopBrowser: boolean
  localDesktop: boolean
  projectFixtures: boolean
  workerSlots: number
  routerEnabled: boolean
  heartbeat?: IsolatedServerOptions['heartbeat']
  localMode: boolean
  allowLan: boolean
  agyAuthState?: NonNullable<IsolatedServerOptions['auth']>['state']
  agyAuthModes?: string
  agyAuthDir?: string
  appsProvider?: { url: string; callback: string; ambientClock: string }
  sttBrokerUrl?: string
  sttBrokerRegistrationToken?: string
  vaultEnabled?: boolean
}

type Ops = NonNullable<IsolatedServerOptions['ops']>
type PairingInput = { label: string; role?: 'owner' | 'device'; url?: string; ttlSeconds?: number; maxUses?: number }

export async function pairingOps(gatewayPort: number, allocatePort: () => Promise<number> = () => freePort()): Promise<Ops> {
  return {
    port: await allocatePort(),
    token: 'playwright-isolated-ops-token',
    publicOrigin: 'http://127.0.0.1:' + gatewayPort,
  }
}

export async function issuePairing(ops: Ops, body: PairingInput) {
  const response = await fetch('http://127.0.0.1:' + ops.port + '/api/pairing/create', {
    method: 'POST', headers: { Authorization: 'Bearer ' + ops.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  })
  expect(response.status).toBe(201)
  return pairingCreateResponseSchema.parse(await response.json())
}

function lanOrigin(port: number) {
  return Object.values(networkInterfaces()).flatMap((entries) => entries ?? [])
    .filter(({ family, internal }) => family === 'IPv4' && !internal)
    .map(({ address }) => 'http://' + address + ':' + port)
    .find((origin) => pairingOriginSchema.safeParse(origin).success) ?? 'http://127.0.0.1:' + port
}

function setupGateway(isolation: Awaited<ReturnType<typeof createIsolation>>, options: GatewayOptions, output: string[]) {
  const localScenarioPath = join(isolation.root, 'scenario.json')
  const scenarioPath = options.scenarioPathOverride ?? (options.scenario === 'dynamic'
    ? localScenarioPath
    : fileURLToPath(new URL('../../../../tools/hachimi-ctl/fixtures/' + options.scenario + '.json', import.meta.url)))
  const dumpPath = () => join(projectIo ?? isolation.root, 'fake-agy.json')
  let server: Server | undefined
  let screen: Awaited<ReturnType<typeof startRfbScreen>> | undefined
  let browserMcp: Awaited<ReturnType<typeof startPlaywrightMcpFixture>> | undefined
  let apps: IsolatedServerOptions | undefined
  let ops: IsolatedServerOptions['ops']
  let project: IsolatedServerOptions['project']
  let directory: string | undefined
  let projectIo: string | undefined
  let vaultKeysPath: string | undefined
  let allowLan = options.allowLan

  function current() {
    if (!server) throw new Error('测试网关未启动')
    return server
  }

  function start(port?: number, onOutput: (chunk: string) => void = (chunk) => { output.push(chunk) }) {
    const { localMode, localDesktop, workerSlots, routerEnabled, heartbeat, agyAuthState, agyAuthModes, agyAuthDir, sttBrokerUrl, sttBrokerRegistrationToken } = options
    return startIsolatedServer(isolation, 'http://127.0.0.1:9000', {
      port, vncPort: localDesktop ? undefined : screen?.port, desktopMcpUrl: localDesktop ? undefined : browserMcp?.url,
      workerSlots, routerEnabled, heartbeat,
      vaultKeysPath,
      sttBrokerUrl, sttBrokerRegistrationToken,
      fakeAgy: { scenarioPath, dumpPath: dumpPath(), gateDir: projectIo ?? isolation.gateDir }, project,
      localMode: localMode || localDesktop, localDesktop, allowLan, ops,
      auth: agyAuthState || agyAuthModes || agyAuthDir ? {
        directory: agyAuthDir ?? join(isolation.root, 'agy-auth'), state: agyAuthState, modes: agyAuthModes,
        delayMs: 500,
      } : undefined,
      ...apps, onOutput,
    })
  }

  async function stop() {
    await server?.stop('SIGTERM', 2000)
    server = undefined
  }

  function request(url: string, token: string, path: string, options?: { method: string; body?: object; timeoutMs?: number }) {
    return fetch(url + '/api/' + path, {
      method: options?.method,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: options?.body && JSON.stringify(options.body),
      signal: AbortSignal.timeout(options?.timeoutMs ?? 5000),
    })
  }

  return {
    async launch() {
      if (options.vaultEnabled || options.sttBrokerUrl) {
        vaultKeysPath = join(isolation.root, 'vault.keys.json')
        await writeFile(
          vaultKeysPath,
          JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
          { mode: 0o600 },
        )
      }
      if (options.scenario === 'dynamic' && !options.scenarioPathOverride) {
        await writeFile(localScenarioPath, JSON.stringify({ steps: [] }))
      }
      if (options.appsProvider) {
        const { url, callback, ambientClock } = options.appsProvider
        apps = await appsGateway(isolation.root, url, callback, ambientClock)
      }
      if (options.desktopEnabled && !options.localDesktop) screen = await startRfbScreen()
      if (options.desktopBrowser && !options.localDesktop) {
        let mainPixel = [132, 104, 82]
        browserMcp = await startPlaywrightMcpFixture({
          control: fixtureDesktopControl(view => screen?.paint(view.kind === 'main' ? mainPixel : [72, 113, 161])),
          onCall({ name }) {
            if (name === 'browser_click') {
              mainPixel = submittedPixel
              screen?.paint(mainPixel)
            }
          },
        })
      }
      if (options.projectFixtures && process.platform === 'darwin') {
        const root = await realpath(isolation.root)
        const roots = join(root, 'projects')
        const data = join(root, 'data')
        projectIo = join(root, 'io')
        directory = join(roots, 'demo-repo')
        await Promise.all([directory, data, projectIo].map((path) => mkdir(path, { recursive: true })))
        const git = await runIsolatedCommand('/usr/bin/git', ['init', '-b', 'main'], { cwd: directory })
        if (git.exitCode !== 0) throw new Error('无法初始化项目测试目录')
        project = { roots, data, io: projectIo, runtime: fileURLToPath(new URL('../../../../', import.meta.url)) }
      }
      if (!options.localMode && !options.localDesktop) {
        await launchWithPortRetry(async ({ allocatePort, captureOutput }) => {
          const port = await allocatePort()
          ops = await pairingOps(port, allocatePort)
          server = await start(port, captureOutput)
        }, {
          onAttemptOutput: (chunk) => { output.push(chunk) },
          cleanupAttempt: stop,
        })
      } else {
        server = await start()
      }
    },
    async dispose() {
      try { await stop() }
      finally { await Promise.all([screen?.close(), browserMcp?.close()]) }
    },
    get url() { return current().url },
    get authToken() { return current().authToken },
    get database() { return isolation.database },
    get workspace() { return isolation.workspace },
    get projectDirectory() { return directory },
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
      if (!options.localMode && !options.localDesktop) throw new Error('测试网关未配置本机模式')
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
    async createPairing(body: PairingInput) {
      if (ops) return issuePairing(ops, body)
      if ((options.localMode || options.localDesktop) && server) {
        const response = await fetch(server.url + '/api/pairing/create', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + server.authToken, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...body, url: body.url ?? server.url }),
          signal: AbortSignal.timeout(5000),
        })
        expect(response.status).toBe(201)
        return pairingCreateResponseSchema.parse(await response.json())
      }
      throw new Error('测试网关未配置运维监听器')
    },
    writeScenario(data: unknown) {
      if (!options.scenarioPathOverride && options.scenario !== 'dynamic') {
        throw new Error('仅动态剧本或 scenarioPathOverride 允许写入')
      }
      return writeFile(scenarioPath, JSON.stringify(data))
    },
    async waitForGate(name: string, timeout?: number) {
      const path = join(projectIo ?? isolation.gateDir, name + '.reached')
      await expect.poll(() => access(path).then(() => true, () => false), { timeout }).toBe(true)
    },
    release: (name: string) => writeFile(join(projectIo ?? isolation.gateDir, name + '.release'), ''),
    request: (path: string, options?: { method: string; body?: object; timeoutMs?: number }) => request(current().url, current().authToken, path, options),
    effects: () => readFile(dumpPath() + '.effects', 'utf8'),
    setHeartbeatTasks: (text: string) => writeFile(join(isolation.workspace, 'HEARTBEAT.md'), text),
  }
}

export type Gateway = Omit<ReturnType<typeof setupGateway>, 'launch' | 'dispose'>

export async function withIsolatedGateway(overrides: Partial<GatewayOptions>, use: (gateway: Gateway) => Promise<void>, info: TestInfo) {
  const isolation = await createIsolation()
  const options = { scenario: 'dot-composer', desktopEnabled: false, desktopBrowser: false, localDesktop: false, projectFixtures: false, workerSlots: 1, routerEnabled: false, localMode: false, allowLan: false, ...overrides }
  const output: string[] = []
  const gateway = setupGateway(isolation, options, output)
  try {
    await gateway.launch()
    await use(gateway)
  } finally {
    try { await gateway.dispose() }
    finally {
      await isolation.cleanup()
      await info.attach(options.localMode || options.localDesktop ? 'local-gateway-output' : 'gateway-output', { body: output.join(''), contentType: 'text/plain' })
    }
  }
}

export const test = base.extend<GatewayOptions & { gateway: Gateway }>({
  scenario: ['dot-composer', { option: true }],
  scenarioPathOverride: [undefined, { option: true }],
  desktopEnabled: [false, { option: true }],
  desktopBrowser: [false, { option: true }],
  localDesktop: [false, { option: true }],
  projectFixtures: [false, { option: true }],
  workerSlots: [1, { option: true }],
  routerEnabled: [false, { option: true }],
  heartbeat: [undefined, { option: true }],
  localMode: [false, { option: true }],
  allowLan: [false, { option: true }],
  agyAuthState: [undefined, { option: true }],
  agyAuthModes: [undefined, { option: true }],
  agyAuthDir: [undefined, { option: true }],
  sttBrokerUrl: [undefined, { option: true }],
  sttBrokerRegistrationToken: [undefined, { option: true }],
  vaultEnabled: [false, { option: true }],
  gateway: async ({ scenario, scenarioPathOverride, desktopEnabled, desktopBrowser, localDesktop, projectFixtures, workerSlots, routerEnabled, heartbeat, localMode, allowLan, agyAuthState, agyAuthModes, agyAuthDir, sttBrokerUrl, sttBrokerRegistrationToken, vaultEnabled }, use, info) => {
    await withIsolatedGateway({ scenario, scenarioPathOverride, desktopEnabled, desktopBrowser, localDesktop, projectFixtures, workerSlots, routerEnabled, heartbeat, localMode, allowLan, agyAuthState, agyAuthModes, agyAuthDir, sttBrokerUrl, sttBrokerRegistrationToken, vaultEnabled }, use, info)
  },
})

export async function expectPairingOnly(settings: Locator) {
  await expect(settings.getByText('高级：手动输入地址与密钥', { exact: true })).toHaveCount(0)
  await expect(settings.getByLabel('网关地址', { exact: true })).toHaveCount(0)
  await expect(settings.getByLabel('Bearer Token', { exact: true })).toHaveCount(0)
}

export async function pairInSettings(page: Page, pairing: string) {
  const settings = page.getByRole('dialog', { name: '通用', exact: true })
  await expectPairingOnly(settings)
  const fallback = settings.getByRole('button', { name: '使用配对码' })
  if (await fallback.isVisible()) await fallback.click()
  await settings.getByRole('textbox', { name: '配对码', exact: true }).fill(pairing)
  const redeem = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/pairing/redeem' && response.request().method() === 'POST')
  await settings.getByRole('button', { name: '确认配对' }).click()
  const credentials = pairingRedeemResponseSchema.parse(await (await redeem).json())
  await waitForConnected(page)
  return credentials
}

export async function acceptConsent(page: Page) {
  const consentButton = page.getByRole('button', { name: /^(?:同意并继续|Agree and Continue)$/u })
  await expect(consentButton).toBeVisible()
  await consentButton.click()
}

export async function openDot(page: Page, gateway: Pick<Gateway, 'createPairing'>) {
  const { pairing } = await gateway.createPairing({ label: 'Hachimi', role: 'owner' })
  await page.goto('/')
  await acceptConsent(page)
  await page.getByRole('button', { name: '配对连接', exact: true }).click()
  await pairInSettings(page, pairing)
  await page.getByRole('dialog', { name: '通用', exact: true }).getByRole('button', { name: '关闭', exact: true }).click()
}

export function waitForConnected(page: Page) {
  return expect(page.getByRole('button', { name: 'Hachimi，设置与管理，已连接' })).toBeVisible()
}

export async function navigate(page: Page, label: string) {
  await page.getByRole('button', { name: /^Hachimi，设置与管理/ }).click()
  if (label !== '通用') await page.getByRole('navigation', { name: '管理分类' }).getByRole('button', { name: label, exact: true }).click()
}
