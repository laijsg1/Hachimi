import { readFile, writeFile } from 'node:fs/promises'
import { expect } from '@playwright/test'
import type { Locator } from '@playwright/test'
import { wsFrameV2Schema } from '@hachimi/protocol'
import { acceptConsent, expectPairingOnly, navigate, pairInSettings, test } from './fixtures/isolated-gateway.ts'
import { startProductionProxy } from './fixtures/production-proxy.ts'

test.use({ desktopEnabled: true, scenario: 'browser-timeline' })

async function measureButtonContrast(button: Locator) {
  await expect(button).toBeVisible()
  await expect(button).toBeEnabled()
  return button.evaluate((element) => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) throw new Error('Canvas unavailable')

    function linear(value: number) {
      const channel = value / 255
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
    }

    function luminance([red = 0, green = 0, blue = 0]: Uint8ClampedArray) {
      return linear(red) * 0.2126 + linear(green) * 0.7152 + linear(blue) * 0.0722
    }

    const layers: string[] = []
    for (let node: Element | null = element; node; node = node.parentElement) {
      layers.unshift(getComputedStyle(node).backgroundColor)
    }
    for (const background of layers) {
      context.fillStyle = background
      context.fillRect(0, 0, 1, 1)
    }
    const background = context.getImageData(0, 0, 1, 1).data
    const foreground = getComputedStyle(element).color
    context.fillStyle = foreground
    context.fillRect(0, 0, 1, 1)
    const values = [luminance(background), luminance(context.getImageData(0, 0, 1, 1).data)]
    return { foreground, background: Array.from(background), ratio: (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05) }
  })
}

test('生产 Web 深色按钮对比度与 VPS 配对提示换行', async ({ page, gateway }, info) => {
  const proxy = await startProductionProxy(gateway.url)
  try {
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
    await page.goto(proxy.url)
    await acceptConsent(page)
    await navigate(page, '通用')
    const settings = page.getByRole('dialog', { name: '通用', exact: true })
    await settings.getByRole('combobox', { name: '主题' }).selectOption('dark')
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')

    const hint = settings.locator('code').filter({ hasText: 'deploy/pair-vps.sh' })
    await expect(hint).toBeVisible()
    const pathLines = await hint.evaluate((code) => {
      const path = '/opt/hachimi/deploy/pair-vps.sh'
      const nodes = document.createTreeWalker(code, NodeFilter.SHOW_TEXT)
      for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
        const start = node.textContent?.indexOf(path) ?? -1
        if (start < 0) continue
        const range = document.createRange()
        range.setStart(node, start)
        range.setEnd(node, start + path.length)
        return range.getClientRects().length
      }
      throw new Error('Pairing script path is missing')
    })
    await hint.scrollIntoViewIfNeeded()
    await page.screenshot({ path: info.outputPath('dark-pairing.png') })
    expect.soft(pathLines).toBe(1)

    const { pairing } = await gateway.createPairing({ label: '生产工作台', role: 'owner', url: proxy.url })
    await pairInSettings(page, pairing)
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    await page.mouse.move(0, 0)
    const header = page.locator('.header-identity')
    const composer = page.locator('.composer-icon[aria-label="添加附件"]')
    const mobile = Boolean(info.project.use.isMobile)
    const ghost = mobile ? null : page.getByRole('button', { name: '云电脑', exact: true })
    const buttons = {
      '.header-identity': await measureButtonContrast(header),
      '.composer-icon': await measureButtonContrast(composer),
      ...(ghost ? { ghost: await measureButtonContrast(ghost) } : {}),
    }
    await page.screenshot({ path: info.outputPath('dark-workbench.png') })

    await navigate(page, '应用')
    await page.mouse.move(0, 0)
    const apps = page.getByRole('dialog', { name: '应用', exact: true })
    const outline = apps.getByRole('button', { name: '重试', exact: true })
    const current = apps.locator('.settings-link[aria-current="page"]')
    const settingsButtons = {
      outline: await measureButtonContrast(outline),
      '.settings-link[aria-current="page"]': await measureButtonContrast(current),
    }
    await page.screenshot({ path: info.outputPath('dark-apps.png') })
    await page.addStyleTag({ content: '@layer base { button { color-scheme: light; color: ButtonText; } }' })
    const settingsLightButtonText = {
      outline: await measureButtonContrast(outline),
      '.settings-link[aria-current="page"]': await measureButtonContrast(current),
    }
    await apps.getByRole('button', { name: '关闭' }).click()
    await page.mouse.move(0, 0)
    const lightButtonText = {
      ...settingsLightButtonText,
      '.header-identity': await measureButtonContrast(header),
      '.composer-icon': await measureButtonContrast(composer),
      ...(ghost ? { ghost: await measureButtonContrast(ghost) } : {}),
    }
    const contrast = { ...buttons, ...settingsButtons }
    await writeFile(info.outputPath('dark-contrast.json'), JSON.stringify({ pathLines, contrast, lightButtonText }, null, 2))
    for (const measurements of [contrast, lightButtonText]) {
      for (const [name, { ratio }] of Object.entries(measurements)) expect.soft(ratio, name).toBeGreaterThanOrEqual(4.5)
    }
  } finally {
    await page.close().finally(() => proxy.close())
  }
})

test('生产 Web 经同源反代连接、收发消息、传输附件并渲染云电脑', async ({ page, gateway, request }, info) => {
  const proxy = await startProductionProxy(gateway.url)
  try {
    const errors: string[] = []
    const assets = new Map<string, number>()
    const replies: string[] = []
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()) })
    page.on('pageerror', (error) => { errors.push(error.message) })
    page.on('response', (response) => {
      const url = new URL(response.url())
      if (url.origin === proxy.url) assets.set(url.pathname, response.status())
    })
    page.on('websocket', (socket) => {
      if (new URL(socket.url()).pathname !== '/ws') return
      socket.on('framereceived', ({ payload }) => {
        const frame = wsFrameV2Schema.safeParse(JSON.parse(payload.toString()))
        if (frame.success && frame.data.type === 'message.created' && frame.data.message.kind === 'worker_result') {
          replies.push(frame.data.message.text)
        }
      })
    })

    const health = await request.get(proxy.url + '/health')
    expect(health.status()).toBe(200)
    expect(await health.json()).toEqual({ status: 'ok' })
    const home = await request.get(proxy.url + '/')
    const fallback = await request.get(proxy.url + '/client/deep-link')
    expect(fallback.ok()).toBe(true)
    expect(await fallback.text()).toBe(await home.text())
    const callback = await request.get(proxy.url + '/mcp-oauth/callback')
    expect(callback.status()).toBe((await request.get(gateway.url + '/mcp-oauth/callback')).status())
    expect(await callback.text()).not.toBe(await home.text())
    for (const path of ['/favicon.svg', '/pixels/cats.svg', '/pixels/scenes.svg', '/pixels/activity.svg']) {
      const response = await request.get(proxy.url + path)
      expect(response.ok()).toBe(true)
      expect(response.headers()['content-type']).toBe('image/svg+xml')
      expect(await response.text()).toContain('<svg')
    }

    await page.goto(proxy.url + '/')
    await acceptConsent(page)
    expect([...assets]).toContainEqual([expect.stringMatching(/^\/assets\/index-[\w-]+\.js$/u), 200])
    await page.getByRole('button', { name: 'Hachimi，设置与管理，未配置' }).click()
    const settings = page.getByRole('dialog', { name: '通用', exact: true })
    await expectPairingOnly(settings)
    const { pairing } = await gateway.createPairing({ label: '生产工作台', role: 'owner', url: proxy.url })
    const workbenchSocket = page.waitForEvent('websocket', (socket) => new URL(socket.url()).pathname === '/ws')
    await page.screenshot({ path: info.outputPath('same-origin-settings.png') })
    const { bearerToken } = await pairInSettings(page, pairing)
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    expect(new URL((await workbenchSocket).url()).host).toBe(new URL(proxy.url).host)

    const bytes = Buffer.from('生产反代附件验证')
    const picker = page.waitForEvent('filechooser')
    await page.getByRole('button', { name: '添加附件' }).click()
    const upload = page.waitForResponse((response) => response.url() === proxy.url + '/api/attachments'
      && response.request().method() === 'POST')
    await (await picker).setFiles([{ name: 'proxy.txt', mimeType: 'text/plain', buffer: bytes }])
    expect((await upload).status()).toBe(200)
    await page.getByRole('textbox', { name: '任务' }).fill('查询历史后继续')
    const admission = page.waitForResponse((response) => response.url() === proxy.url + '/api/primary/messages'
      && response.request().method() === 'POST')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    expect((await admission).status()).toBe(200)
    await expect(page.getByText('最新回合已完成', { exact: true })).toBeVisible()
    await expect.poll(() => replies).toContain('最新回合已完成')

    const fileRequest = page.waitForResponse((response) => response.url().startsWith(proxy.url + '/api/attachments/')
      && response.request().method() === 'GET')
    const download = page.waitForEvent('download')
    await page.getByRole('button', { name: '下载 proxy.txt' }).click()
    const response = await fileRequest
    expect(response.status()).toBe(200)
    expect(await response.request().headerValue('authorization')).toBe('Bearer ' + bearerToken)
    const file = await download
    expect(file.suggestedFilename()).toBe('proxy.txt')
    expect(await readFile(await file.path())).toEqual(bytes)
    await page.screenshot({ path: info.outputPath('proxied-conversation.png') })

    const vncSocket = page.waitForEvent('websocket', (socket) => new URL(socket.url()).pathname === '/ws/vnc')
    if (info.project.use.isMobile) {
      await page.getByRole('button', { name: /^Hachimi，设置与管理/u }).click()
      await page.getByRole('dialog', { name: '通用', exact: true }).getByRole('button', { name: '打开云电脑', exact: true }).click()
    } else {
      await page.getByRole('button', { name: '云电脑', exact: true }).click()
    }
    expect(new URL((await vncSocket).url()).host).toBe(new URL(proxy.url).host)
    const desktop = page.getByRole('dialog', { name: '云电脑' })
    const canvas = desktop.locator('canvas')
    await expect(canvas).toBeVisible()
    await expect.poll(() => canvas.evaluate((surface: HTMLCanvasElement) =>
      Array.from(surface.getContext('2d')?.getImageData(0, 0, 1, 1).data ?? []),
    )).toEqual([132, 104, 82, 255])
    expect([...assets]).toContainEqual([expect.stringMatching(/^\/assets\/rfb-[\w-]+\.js$/u), 200])
    await page.screenshot({ path: info.outputPath('proxied-vnc.png') })
    await desktop.getByRole('button', { name: '关闭' }).click()
    await expect(desktop).toHaveCount(0)
    expect(errors).toEqual([])
  } finally {
    await page.close().finally(() => proxy.close())
  }
})
