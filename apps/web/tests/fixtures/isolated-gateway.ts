import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test as base } from '@playwright/test'
import type { Page } from '@playwright/test'
import { createIsolation, startIsolatedServer } from '../../../../tools/hachimi-ctl/src/isolated-process.ts'

type Server = Awaited<ReturnType<typeof startIsolatedServer>>

export const test = base.extend<{
  scenario: string
  gateway: {
    readonly url: string
    restart: () => Promise<void>
    waitForGate: (name: string) => Promise<void>
    release: (name: string) => Promise<void>
    effects: () => Promise<string>
  }
}>({
  scenario: ['dot-composer', { option: true }],
  gateway: async ({ scenario }, use, info) => {
    const isolation = await createIsolation()
    const scenarioPath = fileURLToPath(new URL(
      '../../../../tools/hachimi-ctl/fixtures/' + scenario + '.json', import.meta.url,
    ))
    const dumpPath = join(isolation.root, 'fake-agy.json')
    let server: Server | undefined
    const output: string[] = []
    const authToken = 'playwright-isolated-dot-token'
    const start = (port?: number) => startIsolatedServer(isolation, 'http://127.0.0.1:9000', {
      authToken, port,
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
        async waitForGate(name) {
          const path = join(isolation.gateDir, name + '.reached')
          await expect.poll(() => access(path).then(() => true, () => false)).toBe(true)
        },
        release: (name) => writeFile(join(isolation.gateDir, name + '.release'), ''),
        effects: () => readFile(dumpPath + '.effects', 'utf8'),
      })
    } finally {
      await server?.stop()
      await isolation.cleanup()
      await info.attach('gateway-output', { body: output.join(''), contentType: 'text/plain' })
    }
  },
})

export async function openDot(page: Page, gatewayUrl: string) {
  await page.goto('/')
  await page.getByRole('button', { name: '连接设置，未配置' }).click()
  const settings = page.getByRole('dialog', { name: '连接设置' })
  await settings.getByLabel('网关地址').fill(gatewayUrl)
  await settings.getByLabel('Bearer Token').fill('playwright-isolated-dot-token')
  await settings.getByRole('button', { name: '保存并连接' }).click()
  await waitForConnected(page)
}

export function waitForConnected(page: Page) {
  return expect(page.getByRole('button', { name: '连接设置，已连接' })).toBeVisible()
}
