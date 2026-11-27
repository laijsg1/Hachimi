import { readFile } from 'node:fs/promises'
import { expect } from '@playwright/test'
import { wsFrameV2Schema } from '@hachimi/protocol'
import { openManualConnection, test, waitForConnected } from './fixtures/isolated-gateway.ts'
import { startProductionProxy } from './fixtures/production-proxy.ts'

test.use({ desktopEnabled: true, scenario: 'browser-timeline' })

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
    expect([...assets]).toContainEqual([expect.stringMatching(/^\/assets\/index-[\w-]+\.js$/u), 200])
    await page.getByRole('button', { name: 'Hachimi，设置与管理，未配置' }).click()
    const settings = page.getByRole('dialog', { name: '通用', exact: true })
    await openManualConnection(settings)
    const launcher = settings.locator('svg[data-pixel="launcher"] use')
    await expect.poll(() => launcher.evaluate((sprite: SVGGraphicsElement) => sprite.getBBox().width)).toBeGreaterThan(0)
    await expect(settings.getByLabel('网关地址')).toHaveValue('')
    await settings.getByLabel('Bearer Token').fill(gateway.authToken)
    const workbenchSocket = page.waitForEvent('websocket', (socket) => new URL(socket.url()).pathname === '/ws')
    await page.screenshot({ path: info.outputPath('same-origin-settings.png') })
    await settings.getByRole('button', { name: '保存并连接' }).click()
    await waitForConnected(page)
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
    expect(replies).toContain('最新回合已完成')

    const fileRequest = page.waitForResponse((response) => response.url().startsWith(proxy.url + '/api/attachments/')
      && response.request().method() === 'GET')
    const download = page.waitForEvent('download')
    await page.getByRole('button', { name: '下载 proxy.txt' }).click()
    const response = await fileRequest
    expect(response.status()).toBe(200)
    expect(await response.request().headerValue('authorization')).toBe('Bearer ' + gateway.authToken)
    const file = await download
    expect(file.suggestedFilename()).toBe('proxy.txt')
    expect(await readFile(await file.path())).toEqual(bytes)
    await page.screenshot({ path: info.outputPath('proxied-conversation.png') })

    const vncSocket = page.waitForEvent('websocket', (socket) => new URL(socket.url()).pathname === '/ws/vnc')
    await page.getByRole('button', { name: '云电脑', exact: true }).click()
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
