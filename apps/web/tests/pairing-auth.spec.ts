import { devices, expect } from '@playwright/test'
import type { BrowserContext, Locator, Page, TestInfo } from '@playwright/test'
import { decodePairingBundle, deviceListResponseSchema, encodePairingBundle, pairingRedeemResponseSchema } from '@hachimi/protocol'
import type { LocalGatewayInfo, RemoteProfileSecret } from '../src/framework/native/desktop-runtime.ts'
import { acceptConsent, expectPairingOnly, navigate, test, waitForConnected, withIsolatedGateway } from './fixtures/isolated-gateway.ts'
import type { Gateway } from './fixtures/isolated-gateway.ts'

const settings = (page: Page) => page.getByRole('dialog', { name: '通用', exact: true })
const account = (page: Page) => page.getByRole('dialog', { name: '账号', exact: true })
const auth = (page: Page) => account(page).getByRole('region', { name: 'Antigravity 登录' })
const loginButton = '使用 Google 登录 Antigravity'
const revokedNotice = '设备授权已失效，请重新配对'

async function pair(page: Page, bundle: string, expectedName: string, label?: string) {
  const dialog = settings(page)
  await expectPairingOnly(dialog)
  const fallback = dialog.getByRole('button', { name: '使用配对码' })
  if (await fallback.isVisible()) await fallback.click()
  await expect(dialog.getByText('一次配对，长期使用。配对码默认仅可兑换一次，用于绑定此设备。')).toBeVisible()
  const deviceName = dialog.getByRole('textbox', { name: '设备名称' })
  await expect(deviceName).toHaveValue(expectedName)
  if (label) await deviceName.fill(label)
  await dialog.getByRole('textbox', { name: '配对码', exact: true }).fill(bundle)
  const origin = new URL(decodePairingBundle(bundle).url)
  await expect(dialog.getByText('目标主机：' + origin.host)).toBeVisible()
  const submittedName = label ?? expectedName
  await expect(deviceName).toHaveValue(submittedName)
  const [redeemed] = await Promise.all([
    page.waitForResponse((response) => response.url() === origin.origin + '/api/pairing/redeem' && response.request().method() === 'POST'),
    dialog.getByRole('button', { name: '确认配对' }).click(),
  ])
  expect(redeemed.status()).toBe(201)
  expect((redeemed.request().postDataJSON() as { deviceName?: string } | null)?.deviceName).toBe(submittedName)
  const payload = pairingRedeemResponseSchema.parse(await redeemed.json())
  await waitForConnected(page)
  await expect(dialog.getByRole('button', { name: '取消配对' })).toBeVisible()
  await expectPairingOnly(dialog)
  await expect(dialog.getByText('此设备已长期配对，直到你取消配对或设备授权被撤销。')).toBeVisible()
  return payload
}

async function checkSettingsAppearance(dialog: Locator, info: TestInfo, stage: string) {
  for (const theme of ['light', 'dark'] as const) {
    await dialog.getByRole('combobox', { name: '主题' }).selectOption(theme)
    await expect(dialog.page().locator('html')).toHaveAttribute('data-theme', theme)
    const results = await dialog.evaluate((element) => {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 1
      const context = canvas.getContext('2d', { willReadFrequently: true })
      if (!context) throw new Error('Canvas unavailable')

      function luminance() {
        if (!context) throw new Error('Canvas unavailable')
        const pixels = context.getImageData(0, 0, 1, 1).data
        const weights = [0.2126, 0.7152, 0.0722]
        return Array.from(pixels.slice(0, 3)).reduce((sum, value, index) => {
          const channel = value / 255
          const linear = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
          return sum + linear * weights[index]!
        }, 0)
      }

      const boxes = [document.documentElement, element,
        ...element.querySelectorAll('.drawer-content, .settings-group, .settings-row, .settings-mode-switch')]
      const overflow = boxes.filter((box) => box.scrollWidth > box.clientWidth)
        .map((box) => ({ className: box.className, width: box.scrollWidth - box.clientWidth }))
      const text = '.settings-group-label, .settings-mode-switch button, .settings-badge, .settings-badge span, '
        + '.settings-row :is(button, input, p, time, label, span, dt, dd), .settings-row[role="alert"]'
      const ratios = Array.from(element.querySelectorAll(text)).filter((item) => item.checkVisibility()
        && !item.matches(':disabled, [type="checkbox"], [aria-hidden="true"]') && !item.closest('[aria-hidden="true"]')
        && (item instanceof HTMLInputElement || Array.from(item.childNodes).some((node) => node.nodeType === 3 && node.textContent?.trim())))
        .map((item) => {
          const backgrounds: string[] = []
          for (let node: Element | null = item; node; node = node.parentElement) {
            backgrounds.unshift(getComputedStyle(node).backgroundColor)
          }
          context.clearRect(0, 0, 1, 1)
          for (const color of backgrounds) {
            context.fillStyle = color
            context.fillRect(0, 0, 1, 1)
          }
          const background = luminance()
          const placeholder = item instanceof HTMLInputElement && !item.value && item.placeholder
          context.fillStyle = getComputedStyle(item, placeholder ? '::placeholder' : null).color
          context.fillRect(0, 0, 1, 1)
          const foreground = luminance()
          return {
            text: item.getAttribute('placeholder') ?? item.textContent?.trim() ?? '',
            ratio: (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05),
          }
        })
      return { overflow, ratios }
    })
    await info.attach(stage + '-' + theme + '-contrast', { body: JSON.stringify(results, null, 2), contentType: 'application/json' })
    expect(results.overflow).toEqual([])
    expect(results.ratios.length).toBeGreaterThan(5)
    expect(results.ratios.filter(({ ratio }) => ratio < 4.5)).toEqual([])
  }
}

test.describe('远程配对与授权码登录', () => {
  test.use({ agyAuthState: 'signed_out', agyAuthModes: 'code', scenario: 'workbench-ui', reducedMotion: 'reduce' })

  test('只用 VPS 配对码连接，完成 Google 授权码登录、对话和退出', async ({ page, context, gateway }, info) => {
    const invitation = await gateway.createPairing({ label: '远程 Hachimi', role: 'owner' })
    const name = info.project.use.isMobile ? 'iPhone' : '当前设备'
    await context.route('https://accounts.google.com/**', (route) => route.fulfill({ body: '测试 Google 授权页' }))
    await page.goto('/')
    await acceptConsent(page)
    await page.getByRole('button', { name: '配对连接', exact: true }).click()
    await checkSettingsAppearance(settings(page), info, 'remote-pairing')
    const bundle = decodePairingBundle(invitation.pairing)
    const invalidCode = (bundle.code[0] === 'A' ? 'B' : 'A') + bundle.code.slice(1)
    await settings(page).getByRole('textbox', { name: '配对码', exact: true }).fill(encodePairingBundle({ ...bundle, code: invalidCode }))
    const redeem = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/pairing/redeem')
    await settings(page).getByRole('button', { name: '确认配对' }).click()
    expect(await (await redeem).json()).toEqual({ error: 'invalid_pairing' })
    await expect(settings(page).getByRole('alert')).toContainText('配对码无效、已使用或已过期，请重新生成')
    await page.screenshot({ path: info.outputPath('pairing-invalid-code.png') })
    await pair(page, invitation.pairing, name)
    await expect(settings(page).getByText('远程 Hachimi', { exact: true })).toBeVisible()
    await settings(page).getByRole('button', { name: '关闭', exact: true }).click()
    await expect(page.getByRole('button', { name: '登录 Antigravity', exact: true })).toBeVisible()
    await page.getByRole('button', { name: loginButton, exact: true }).click()
    await expect(auth(page).getByText('登录中', { exact: true })).toBeVisible()
    const popup = context.waitForEvent('page')
    await auth(page).getByRole('button', { name: '打开 Google 授权页' }).click()
    const google = await popup
    await expect(google).toHaveURL(/^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/u)
    await google.close()
    await expect(auth(page).getByRole('button', { name: '复制授权链接' })).toBeVisible()
    await expect(account(page).getByRole('combobox', { name: '主题' })).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('code-login.png') })
    await auth(page).getByRole('textbox', { name: '授权码或回调链接' }).fill('valid-code')
    await auth(page).getByRole('button', { name: '完成登录' }).click()
    await expect(auth(page).getByText('已登录', { exact: false })).toBeVisible()
    await expect(auth(page).getByText('1.0.0', { exact: true })).toBeVisible()
    await page.getByRole('navigation').getByRole('button', { name: '通用', exact: true }).click()
    const current = settings(page).getByRole('region', { name: '已配对设备' }).getByRole('listitem')
    await expect(current).toContainText(name)
    await expect(current).toContainText('当前设备')
    await expect(current).toContainText('主设备')
    await expect(current.locator('time')).toHaveAttribute('datetime', /T/u)
    await settings(page).getByRole('button', { name: '关闭', exact: true }).click()
    await page.getByRole('textbox', { name: '任务' }).fill('任务甲')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await gateway.waitForGate('workbench_a')
    await navigate(page, '账号')
    await auth(page).getByRole('button', { name: '退出登录' }).click()
    const logout = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/agy/auth/logout')
    await auth(page).getByRole('button', { name: '确认退出' }).click()
    const busy = await logout
    expect(busy.status()).toBe(409)
    expect(await busy.json()).toEqual({ error: 'worker_busy' })
    await expect(auth(page).getByRole('alert')).toContainText('Antigravity 正忙，请稍后重试')
    await expect(auth(page).getByRole('status').getByText('已登录', { exact: false })).toBeVisible()
    await page.screenshot({ path: info.outputPath('logout-worker-busy.png') })
    await account(page).getByRole('button', { name: '关闭', exact: true }).click()
    await waitForConnected(page)
    const taskEntry = page.getByRole('button', { name: '后台进行中' })
    await taskEntry.click()
    const drawer = page.getByRole('dialog', { name: '任务与子会话' })
    await expect(drawer.getByRole('region', { name: '任务甲' })).toContainText('执行中')
    await drawer.getByRole('button', { name: '关闭' }).click()
    await gateway.release('workbench_a')
    await expect(taskEntry).toHaveCount(0)
    await page.getByRole('textbox', { name: '任务' }).fill('仅保留摘要')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByRole('list', { name: '消息' }).getByText('改向后的摘要', { exact: true })).toBeVisible()
    await navigate(page, '账号')
    await auth(page).getByRole('button', { name: '退出登录' }).click()
    await auth(page).getByRole('button', { name: '取消', exact: true }).click()
    await expect(auth(page).getByText('已登录', { exact: false })).toBeVisible()
    await auth(page).getByRole('button', { name: '退出登录' }).click()
    await auth(page).getByRole('button', { name: '确认退出' }).click()
    await expect(auth(page).getByText('未登录', { exact: true })).toBeVisible()
    await expect(account(page).getByRole('region', { name: '套餐用量' })).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('signed-out.png') })
    await page.getByRole('navigation').getByRole('button', { name: '通用', exact: true }).click()
    await settings(page).getByRole('button', { name: '取消配对' }).click()
    await settings(page).getByRole('button', { name: '确认取消配对' }).click()
    await expect(settings(page).getByRole('textbox', { name: '配对码', exact: true })).toHaveValue('')
    await settings(page).getByRole('button', { name: '关闭', exact: true }).click()
    await expect(page.getByRole('button', { name: '配对连接', exact: true })).toBeVisible()
  })
})

const localTest = test.extend<{ remoteGateway: Gateway }>({
  remoteGateway: async ({}, use, info) => { await withIsolatedGateway({}, use, info) },
})

async function attachDesktop(
  page: Page,
  gateway: Gateway,
  hooks?: { onBeforeStop?: () => Promise<void>; onAfterStop?: () => void },
) {
  await page.exposeFunction('startTestLocalGateway', gateway.startLocalGateway)
  await page.exposeFunction('stopTestLocalGateway', async () => {
    await hooks?.onBeforeStop?.()
    await gateway.stopLocalGateway()
    hooks?.onAfterStop?.()
  })
  await page.addInitScript(() => {
    const bridge = window as typeof window & {
      startTestLocalGateway: (allowLan: boolean) => Promise<LocalGatewayInfo>
      stopTestLocalGateway: () => Promise<void>
    }
    let local: LocalGatewayInfo | null = null
    let profile: RemoteProfileSecret | null = null
    window.__HACHIMI_DESKTOP_RUNTIME__ = {
      isDesktop: true,
      async startLocalGateway(allowLan) {
        local = await bridge.startTestLocalGateway(allowLan)
        return local
      },
      async stopLocalGateway() {
        await bridge.stopTestLocalGateway()
        local = null
      },
      async getLocalGatewayStatus() { return local },
      async readRemoteProfile() { return profile },
      async writeRemoteProfile(value) { profile = value },
      async deleteRemoteProfile() { profile = null },
      async openExternalUrl() {},
    }
  })
}

async function connectIPhone(peer: BrowserContext, bundle: string) {
  const phone = await peer.newPage()
  await phone.goto('/')
  await acceptConsent(phone)
  await phone.getByRole('button', { name: '配对连接', exact: true }).click()
  await pair(phone, bundle, 'iPhone')
  await settings(phone).getByRole('button', { name: '账号', exact: true }).click()
  await expect(auth(phone).getByText('当前为普通配对设备，由主设备管理 Antigravity 登录。')).toBeVisible()
  await expect(auth(phone).getByRole('button', { name: '退出登录' })).toHaveCount(0)
  await expect(account(phone).getByRole('region', { name: '套餐用量' }).getByText('Google AI Pro')).toBeVisible()
  return phone
}

localTest.describe('本机登录、局域网配对与撤销', () => {
  localTest.skip(({ isMobile }) => isMobile, '桌面运行时发起本机配对，用例内已创建独立 iPhone 390×844 上下文')
  localTest.use({ localMode: true, allowLan: false, agyAuthState: 'signed_out', agyAuthModes: 'browser,code', reducedMotion: 'reduce' })

  localTest('Mac 默认进入远程 VPS，切换本机模式为 iPhone 配对，并恢复被撤销的远程授权', async ({ page, browser, gateway, remoteGateway }, info) => {
    await attachDesktop(page, gateway)
    const invitation = await remoteGateway.createPairing({ label: '远程 Hachimi' })
    await page.goto('/')
    await acceptConsent(page)
    await page.getByRole('button', { name: '配对连接', exact: true }).click()
    const dialog = settings(page)
    await expect(dialog.getByRole('button', { name: '远程 VPS' })).toHaveAttribute('aria-pressed', 'true')
    await dialog.getByRole('button', { name: '本机模式' }).click()
    await dialog.getByRole('button', { name: '确认切换' }).click()
    await expect(dialog.getByRole('button', { name: '本机模式' })).toHaveAttribute('aria-pressed', 'true')
    await waitForConnected(page)
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await page.getByRole('button', { name: '登录 Antigravity', exact: true }).click()
    await expect(auth(page).getByRole('button', { name: '改用授权码登录' })).toBeVisible()
    const login = page.waitForRequest((request) => request.url().endsWith('/agy/auth/login/start'))
    await auth(page).getByRole('button', { name: loginButton }).click()
    expect((await login).postDataJSON()).toEqual({ mode: 'browser' })
    await expect(auth(page).getByText('请在浏览器中完成 Google 登录…')).toBeVisible()
    await expect(auth(page).getByText('已登录', { exact: false })).toBeVisible()
    await expect(account(page).getByRole('region', { name: '套餐用量' }).getByText('Google AI Pro')).toBeVisible()
    await account(page).getByRole('button', { name: '通用', exact: true }).click()
    await expect(dialog.getByRole('button', { name: '本机模式' })).toHaveAttribute('aria-pressed', 'true')
    await expect(dialog.getByText('本机 Mac', { exact: true })).toBeVisible()
    await expectPairingOnly(dialog)
    await dialog.getByRole('switch', { name: '允许同 Wi‑Fi 下的 iPhone 连接' }).check()
    await waitForConnected(page)
    await expect(dialog.getByRole('switch', { name: '允许同 Wi‑Fi 下的 iPhone 连接' })).toBeChecked()
    await dialog.getByRole('button', { name: '生成配对码' }).click()
    const code = dialog.getByRole('textbox', { name: '移动设备配对码' })
    await expect(code).toHaveValue(/^hachimi-pair-v1:/u)
    await expect(dialog.locator('svg[role="img"][aria-label="移动设备配对二维码"]')).toBeVisible()
    const bundle = await code.inputValue()
    await expect(dialog.getByText(decodePairingBundle(bundle).url, { exact: false })).toBeVisible()
    await checkSettingsAppearance(dialog, info, 'local-pairing')
    await page.screenshot({ path: info.outputPath('local-pairing.png') })

    const peer = await browser.newContext({
      baseURL: info.project.use.baseURL, viewport: { width: 390, height: 844 },
      isMobile: true, hasTouch: true, userAgent: devices['iPhone 13'].userAgent,
    })
    try {
      const phone = await connectIPhone(peer, bundle)
      await account(phone).getByRole('button', { name: '通用', exact: true }).click()
      await expect(settings(phone)).toBeVisible()
      await dialog.getByRole('button', { name: '关闭配对码' }).click()
      await expect(code).toHaveCount(0)
      const localDevice = dialog.getByRole('region', { name: '已配对设备' }).getByRole('listitem')
      await expect(localDevice).toContainText('iPhone')
      await expect(localDevice).toContainText('普通设备')
      await localDevice.getByRole('button', { name: '撤销 iPhone' }).click()
      await localDevice.getByRole('button', { name: '确认撤销' }).click()
      await expect(localDevice).toHaveCount(0)
      await expect(settings(phone).getByRole('alert')).toHaveText(revokedNotice)
      await checkSettingsAppearance(settings(phone), info, 'iphone-revoked-pairing')
    } finally { await peer.close() }
    await dialog.getByRole('button', { name: '远程 VPS' }).click()
    await dialog.getByRole('button', { name: '确认切换' }).click()
    await expect(dialog.getByRole('button', { name: '远程 VPS' })).toHaveAttribute('aria-pressed', 'true')
    const redeemed = await pair(page, invitation.pairing, 'Mac 桌面端', '书房 Mac')
    const { devices: paired } = deviceListResponseSchema.parse(await (await remoteGateway.request('devices')).json())
    const device = paired.find(({ id }) => id === redeemed.deviceId)
    expect(device?.id).toBe(redeemed.deviceId)
    expect(device?.name).toBe('书房 Mac')
    expect((await remoteGateway.request('devices/' + device!.id, { method: 'DELETE' })).status).toBe(204)
    await expect(dialog.getByRole('alert')).toHaveText(revokedNotice)
    await checkSettingsAppearance(dialog, info, 'revoked-pairing')
    await page.screenshot({ path: info.outputPath('revoked-pairing.png') })
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await page.locator('header').getByRole('button', { name: '重新配对', exact: true }).click()
    const replacement = await remoteGateway.createPairing({ label: '远程 Hachimi' })
    await pair(page, replacement.pairing, 'Mac 桌面端')
    await expect(dialog.getByText(revokedNotice)).toHaveCount(0)
  })

  localTest('延迟完成 stopLocalGateway 时切换回远程 VPS 不重置已输入的设备名称', async ({ page, gateway, remoteGateway }) => {
    const stopCalled = Promise.withResolvers<void>()
    const allowStop = Promise.withResolvers<void>()
    const stopCompleted = Promise.withResolvers<void>()
    await attachDesktop(page, gateway, {
      onBeforeStop: async () => {
        stopCalled.resolve()
        await allowStop.promise
      },
      onAfterStop: () => {
        stopCompleted.resolve()
      },
    })
    const invitation = await remoteGateway.createPairing({ label: '远程 Hachimi' })
    await page.goto('/')
    await acceptConsent(page)
    await page.getByRole('button', { name: '配对连接', exact: true }).click()
    const dialog = settings(page)
    await dialog.getByRole('button', { name: '本机模式' }).click()
    await dialog.getByRole('button', { name: '确认切换' }).click()
    await waitForConnected(page)

    await dialog.getByRole('button', { name: '远程 VPS' }).click()
    await dialog.getByRole('button', { name: '确认切换' }).click()
    await stopCalled.promise

    const deviceName = dialog.getByRole('textbox', { name: '设备名称' })
    await expect(deviceName).toHaveValue('Mac 桌面端')
    await deviceName.fill('书房 Mac')
    await dialog.getByRole('textbox', { name: '配对码', exact: true }).fill(invitation.pairing)

    // Complete stopLocalGateway while user input is already in the pairing form and wait for store/React commit
    allowStop.resolve()
    await stopCompleted.promise
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    await expect(deviceName).toHaveValue('书房 Mac')

    const origin = new URL(decodePairingBundle(invitation.pairing).url)
    const [redeemed] = await Promise.all([
      page.waitForResponse((response) => response.url() === origin.origin + '/api/pairing/redeem' && response.request().method() === 'POST'),
      dialog.getByRole('button', { name: '确认配对' }).click(),
    ])
    expect(redeemed.status()).toBe(201)
    expect((redeemed.request().postDataJSON() as { deviceName?: string } | null)?.deviceName).toBe('书房 Mac')
    const { deviceId } = pairingRedeemResponseSchema.parse(await redeemed.json())
    await waitForConnected(page)
    const { devices: paired } = deviceListResponseSchema.parse(await (await remoteGateway.request('devices')).json())
    expect(paired.find(({ id }) => id === deviceId)?.name).toBe('书房 Mac')
  })
})
