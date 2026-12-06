import { devices, expect } from '@playwright/test'
import { decodePairingBundle } from '@hachimi/protocol'
import type { RemoteProfileSecret } from '../src/framework/native/desktop-runtime.ts'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { createIsolation, startIsolatedServer } from '../../../tools/hachimi-ctl/src/isolated-process.ts'
import { acceptConsent, pairInSettings, test, waitForConnected } from './fixtures/isolated-gateway.ts'

test.describe('Mac desktop pairing & VPS provisioning', () => {
  test.skip(({ isMobile }) => isMobile, '桌面浏览器的 VPS 配置')

  test('local web provisions a VPS with its SSH fields and redeems the resulting owner invitation', async ({ page, gateway }, info) => {
    const isolation = await createIsolation()
  const fixture = join(isolation.root, 'owner-invitation')
  const invitation = await gateway.createPairing({ label: '自动配置 VPS', role: 'owner' })
  await writeFile(fixture, 'SSH test output\n' + invitation.pairing + '\n')
  const local = await startIsolatedServer(isolation, 'http://127.0.0.1:9000', { localMode: true, vpsPairingFile: fixture })
  let web: Awaited<ReturnType<typeof createServer>> | undefined
  try {
    web = await createServer({
      root: fileURLToPath(new URL('..', import.meta.url)), cacheDir: join(isolation.root, 'vite-cache'),
      clearScreen: false, logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, proxy: { '/api/local/vps-provision': { target: local.url } } },
    })
    await web.listen()
    const address = web.httpServer?.address()
    if (!address || typeof address === 'string') throw new Error('测试网页端口不可用')
    await page.goto('http://127.0.0.1:' + address.port)
    await acceptConsent(page)
    await page.getByRole('button', { name: '配对连接', exact: true }).click()
    const settings = page.getByRole('dialog', { name: '通用' })
    const automatic = settings.getByRole('button', { name: '一键配置 VPS' })
    await expect(automatic).toHaveAttribute('aria-pressed', 'true')
    await settings.getByRole('button', { name: '使用配对码' }).click()
    await expect(settings.getByText(/一次配对，长期使用/u)).toBeVisible()
    await expect(settings.getByRole('textbox', { name: '配对码', exact: true })).toBeVisible()
    await automatic.click()
    await expect(settings.getByLabel('SSH 用户名')).toHaveValue('ubuntu')
    await expect(settings.getByLabel('SSH 端口')).toHaveValue('22')
    await settings.getByLabel('VPS IP / 主机').fill('203.0.113.9')
    await settings.getByLabel('SSH 密钥路径').fill('~/.ssh/vps.pem')
    await page.screenshot({ path: info.outputPath('vps-provision-form.png') })
    const submitted = page.waitForRequest((request) => request.url().endsWith('/api/local/vps-provision') && request.method() === 'POST')
    await settings.getByRole('button', { name: '自动配置并连接' }).click()
    expect((await submitted).postDataJSON()).toEqual({ host: '203.0.113.9', user: 'ubuntu', port: 22, keyPath: '~/.ssh/vps.pem' })
    await waitForConnected(page)
    await expect(settings.getByText('自动配置 VPS', { exact: true })).toBeVisible()
    await expect(settings.getByText('主设备', { exact: false })).toBeVisible()
    await page.screenshot({ path: info.outputPath('vps-connected.png') })
  } finally {
    try { await Promise.all([web?.close(), local.stop('SIGTERM', 2000)]) }
    finally { await isolation.cleanup() }
  }
})

  test('a Mac owner on VPS creates a QR and a phone automatically redeems the scanned bundle', async ({ page, browser, gateway }, info) => {
    const invitation = await gateway.createPairing({ label: 'VPS', role: 'owner' })
  await page.addInitScript(() => {
    let profile: unknown = null
    Object.assign(globalThis, {
      __HACHIMI_DESKTOP_RUNTIME__: {
        isDesktop: true, getLocalGatewayStatus: () => null, readRemoteProfile: () => profile,
        writeRemoteProfile: (value: unknown) => { profile = value },
      },
    })
    localStorage.setItem('hachimi.preferences', JSON.stringify({ runtimeMode: 'remote' }))
  })
  await page.goto('/')
  await acceptConsent(page)
  await page.getByRole('button', { name: '配对连接', exact: true }).click()
  await pairInSettings(page, invitation.pairing)
  const card = page.getByRole('region', { name: '配对 iPhone / 移动设备' })
  await card.getByRole('button', { name: '生成配对码' }).click()
  const qr = card.locator('svg[role="img"]')
  await expect(qr).toBeVisible()
  await qr.screenshot({ path: info.outputPath('vps-pairing-qr.png') })
  const bundle = await card.getByRole('textbox', { name: '移动设备配对码' }).inputValue()
  expect(decodePairingBundle(bundle).url).toBe(gateway.url)

  const { viewport, isMobile, hasTouch, userAgent, deviceScaleFactor } = devices['iPhone 13']
  const peer = await browser.newContext({ viewport, isMobile, hasTouch, userAgent, deviceScaleFactor, baseURL: info.project.use.baseURL })
  try {
    const phone = await peer.newPage()
    await phone.addInitScript((pairing) => {
      const stream = new MediaStream()
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async () => stream })
      Object.defineProperty(HTMLVideoElement.prototype, 'play', { value: async () => undefined })
      Object.defineProperty(HTMLVideoElement.prototype, 'readyState', { get: () => 2 })
      Object.assign(globalThis, { BarcodeDetector: class {
        async detect() { return [{ rawValue: 'invalid' }, { rawValue: pairing }] }
      } })
    }, bundle)
    await phone.goto('/')
    await acceptConsent(phone)
    await phone.getByRole('button', { name: '配对连接', exact: true }).click()
    await phone.getByRole('button', { name: '扫描 Mac 二维码' }).click()
    await waitForConnected(phone)
    await expect(phone.getByText('普通设备', { exact: false })).toBeVisible()
    await phone.screenshot({ path: info.outputPath('iphone-connected-after-scan.png') })
    } finally {
      await peer.close()
    }
  })
})

test.describe('iPhone pairing fallback', () => {
  test.skip(({ isMobile }) => !isMobile, 'iPhone 视口')

  test('mobile offers QR scanning and paste when the browser camera is unavailable', async ({ page }, info) => {
    await page.addInitScript(() => { Object.defineProperty(globalThis, 'BarcodeDetector', { value: undefined }) })
    await page.goto('/')
    await acceptConsent(page)
    await page.getByRole('button', { name: '配对连接', exact: true }).click()
    await expect(page.getByRole('heading', { name: '输入配对码' })).toBeVisible()
    await page.getByRole('button', { name: '扫描 Mac 二维码' }).click()
    await expect(page.getByText('当前浏览器无法扫码，可以输入配对码')).toBeVisible()
    await expect(page.getByRole('textbox', { name: '配对码', exact: true })).toBeVisible()
    await page.screenshot({ path: info.outputPath('iphone-scan-and-paste.png') })
  })
})

test.describe('Mac local setup', () => {
  test.skip(({ isMobile }) => isMobile, '桌面运行时设置')
  test.use({ localMode: true })

  test('offers agy installation and updates the gateway after Tailscale approval', async ({ page, gateway }, info) => {
    const local = await gateway.startLocalGateway(false)
    const authUrl = 'https://login.tailscale.com/a/synthetic'
    const httpsOrigin = 'https://mac.example.ts.net'
    await page.addInitScript(({ local, authUrl, httpsOrigin }) => {
      localStorage.setItem('hachimi.preferences', JSON.stringify({ runtimeMode: 'local' }))
      let status: typeof local = { ...local, agyPath: null }
      const controls = { finishAgy: () => {}, approveTailscale: () => {}, openedUrl: '' }
      controls.approveTailscale = () => {
        status = { ...status, tailscaleOrigin: httpsOrigin, tailscale: { status: 'ready', httpsOrigin } }
      }
      Object.assign(globalThis, { hachimiSetup: controls })
      window.__HACHIMI_DESKTOP_RUNTIME__ = {
        isDesktop: true,
        async startLocalGateway() { return status },
        async stopLocalGateway() {},
        async getLocalGatewayStatus() { return status },
        async readRemoteProfile() { return null },
        async writeRemoteProfile() {},
        async deleteRemoteProfile() {},
        async openExternalUrl(url) { controls.openedUrl = url },
        async installAgy(progress) {
          progress('正在安装 agy')
          await new Promise<void>((resolve) => { controls.finishAgy = resolve })
          status = { ...status, agyPath: local.agyPath }
          return status
        },
        async setupTailscale() {
          status = { ...status, tailscale: { status: 'needs_login', authUrl, message: '请在浏览器完成 Tailscale 授权' } }
          return status
        },
      }
    }, { local, authUrl, httpsOrigin })
    await page.goto('/')
    await acceptConsent(page)
    await waitForConnected(page)
    const menu = page.getByRole('button', { name: 'Hachimi，设置与管理，已连接' })
    await page.getByRole('button', { name: '自动安装 agy' }).click()
    await menu.click()
    const settings = page.getByRole('dialog', { name: '通用' })
    await expect(settings.getByText('正在安装 agy')).toBeVisible()
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    await menu.click()
    await expect(settings.getByText('正在安装 agy')).toBeVisible()
    await page.evaluate('globalThis.hachimiSetup.finishAgy()')
    await expect(settings.getByText(local.agyPath!, { exact: true })).toBeVisible()
    await waitForConnected(page)
    await settings.getByRole('button', { name: '一键启用 Tailscale 远程连接' }).click()
    await expect(settings.getByText('请在浏览器完成 Tailscale 授权')).toBeVisible()
    await expect.poll(() => page.evaluate('globalThis.hachimiSetup.openedUrl')).toBe(authUrl)
    await page.screenshot({ path: info.outputPath('mac-tailscale-login.png') })
    await page.evaluate('globalThis.hachimiSetup.approveTailscale()')
    await expect(settings.getByText(httpsOrigin, { exact: true })).toBeVisible({ timeout: 7000 })
    await settings.getByRole('button', { name: '生成配对码' }).click()
    const code = settings.getByRole('textbox', { name: '移动设备配对码' })
    await expect(code).toHaveValue(/^hachimi-pair-v1:/u)
    expect(decodePairingBundle(await code.inputValue()).url).toBe(httpsOrigin)
    await page.screenshot({ path: info.outputPath('mac-tailscale-qr.png') })
  })
})

test.describe('Mac native key picker & VPS provisioning', () => {
  test.skip(({ isMobile }) => isMobile, '桌面运行时配置')

  test('Mac uses the native file picker and provisions through the desktop runtime', async ({ page, gateway }) => {
    const invitation = await gateway.createPairing({ label: 'Mac 配置的 VPS', role: 'owner' })
  await page.addInitScript((pairing) => {
    let profile: RemoteProfileSecret | null = null
    window.__HACHIMI_DESKTOP_RUNTIME__ = {
      isDesktop: true,
      async startLocalGateway() { throw new Error('测试应处于 VPS 模式') },
      async stopLocalGateway() {},
      async getLocalGatewayStatus() { return null },
      async readRemoteProfile() { return profile },
      async writeRemoteProfile(value) { profile = value },
      async deleteRemoteProfile() { profile = null },
      async openExternalUrl() {},
      async pickSshKey() { return '/Users/fixture/Keys/My VPS.pem' },
      async provisionVps(request, progress) {
        Object.assign(globalThis, { nativeProvisionRequest: request })
        progress('pairing')
        return pairing
      },
    }
    localStorage.setItem('hachimi.preferences', JSON.stringify({ runtimeMode: 'remote' }))
  }, invitation.pairing)
  await page.goto('/')
  await acceptConsent(page)
  await page.getByRole('button', { name: '配对连接', exact: true }).click()
  const settings = page.getByRole('dialog', { name: '通用' })
  await expect(settings.getByRole('button', { name: '一键配置 VPS' })).toHaveAttribute('aria-pressed', 'true')
  await settings.getByLabel('VPS IP / 主机').fill('vps.example')
  await settings.getByRole('button', { name: '选择文件' }).click()
  await expect(settings.getByLabel('SSH 密钥路径')).toHaveValue('/Users/fixture/Keys/My VPS.pem')
  await settings.getByRole('button', { name: '自动配置并连接' }).click()
  await waitForConnected(page)
  expect(await page.evaluate('globalThis.nativeProvisionRequest')).toEqual({
    host: 'vps.example', user: 'ubuntu', port: 22, keyPath: '/Users/fixture/Keys/My VPS.pem',
  })
    await expect(settings.getByText('Mac 配置的 VPS', { exact: true })).toBeVisible()
  })
})
