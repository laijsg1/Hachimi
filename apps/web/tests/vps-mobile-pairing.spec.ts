import { devices, expect } from '@playwright/test'
import { decodePairingBundle } from '@hachimi/protocol'
import { acceptConsent, pairInSettings, test, waitForConnected } from './fixtures/isolated-gateway.ts'

test.describe('Mac desktop pairing', () => {
  test.skip(({ isMobile }) => isMobile, '桌面浏览器的远程配对')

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
