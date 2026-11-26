import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test as base } from '@playwright/test'
import type { Page } from '@playwright/test'
import type { IsolatedServerOptions } from '../../../../tools/hachimi-ctl/src/isolated-process.ts'
import { createIsolation, startIsolatedServer } from '../../../../tools/hachimi-ctl/src/isolated-process.ts'

import { startRfbScreen } from './rfb-screen.ts'

type Server = Awaited<ReturnType<typeof startIsolatedServer>>

export const test = base.extend<{
  scenario: string
  desktopEnabled: boolean
  workerSlots: number
  heartbeat: IsolatedServerOptions['heartbeat']
  gateway: {
    readonly url: string
    restart: () => Promise<void>
    waitForGate: (name: string, timeout?: number) => Promise<void>
    release: (name: string) => Promise<void>
    effects: () => Promise<string>
    setHeartbeatTasks: (text: string) => Promise<void>
    request: (path: string, options?: { method: string; body: object }) => Promise<Response>
  }
}>({
  scenario: ['dot-composer', { option: true }],
  desktopEnabled: [false, { option: true }],
  workerSlots: [1, { option: true }],
  heartbeat: [undefined, { option: true }],
  gateway: async ({ scenario, desktopEnabled, workerSlots, heartbeat }, use, info) => {
    const isolation = await createIsolation()
    const scenarioPath = fileURLToPath(new URL(
      '../../../../tools/hachimi-ctl/fixtures/' + scenario + '.json', import.meta.url,
    ))
    const dumpPath = join(isolation.root, 'fake-agy.json')
    let server: Server | undefined
    const output: string[] = []
    const authToken = 'playwright-isolated-dot-token'
    const screen = desktopEnabled ? await startRfbScreen() : undefined
    const start = (port?: number) => startIsolatedServer(isolation, 'http://127.0.0.1:9000', {
      authToken, port, vncPort: screen?.port, workerSlots, heartbeat,
      fakeAgy: { scenarioPath, dumpPath },
      onOutput: (chunk) => { output.push(chunk) },
    })

    try {
      server = await start()
      const { url } = server
      await use({
        url,
        async restart() {
          const previous = server
          if (!previous) throw new Error('测试网关未启动')
          await previous.stop('SIGKILL')
          server = await start(previous.port)
        },
        async waitForGate(name, timeout) {
          const path = join(isolation.gateDir, name + '.reached')
          await expect.poll(() => access(path).then(() => true, () => false), { timeout }).toBe(true)
        },
        release: (name) => writeFile(join(isolation.gateDir, name + '.release'), ''),
        request: (path, options) => fetch(url + '/api/' + path, {
          method: options?.method,
          headers: { Authorization: 'Bearer ' + authToken, 'Content-Type': 'application/json' },
          body: options && JSON.stringify(options.body),
          signal: AbortSignal.timeout(5000),
        }),
        effects: () => readFile(dumpPath + '.effects', 'utf8'),
        setHeartbeatTasks: (text) => writeFile(join(isolation.workspace, 'HEARTBEAT.md'), text),
      })
    } finally {
      await server?.stop()
      await screen?.close()
      await isolation.cleanup()
      await info.attach('gateway-output', { body: output.join(''), contentType: 'text/plain' })
    }
  },
})

export async function openDot(page: Page, gatewayUrl: string) {
  await page.goto('/')
  await page.getByRole('button', { name: '连接设置，未配置' }).click()
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  await settings.getByLabel('网关地址').fill(gatewayUrl)
  await settings.getByLabel('Bearer Token').fill('playwright-isolated-dot-token')
  await settings.getByRole('button', { name: '保存并连接' }).click()
  await waitForConnected(page)
}

export function waitForConnected(page: Page) {
  return expect(page.getByRole('button', { name: '连接设置，已连接' })).toBeVisible()
}

export async function navigate(page: Page, label: string) {
  const menu = page.getByRole('button', { name: '打开导航' })
  if (await menu.isVisible()) await menu.click()
  await page.getByRole('navigation', { name: '工作台导航' }).getByRole('button', { name: label, exact: true }).click()
}
