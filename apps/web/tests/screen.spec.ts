import { expect } from '@playwright/test'
import type { Page, Response } from '@playwright/test'
import { openDot, test } from './fixtures/isolated-gateway.ts'

test.use({ desktopEnabled: true })

async function openCloudDesktop(page: Page, mobile: boolean) {
  if (!mobile) {
    await page.getByRole('button', { name: '云电脑', exact: true }).click()
    return
  }
  await page.getByRole('button', { name: /^Hachimi，设置与管理/u }).click()
  const settings = page.getByRole('dialog', { name: '通用', exact: true })
  await settings.getByRole('button', { name: '打开云电脑', exact: true }).click()
}

test('云电脑默认折叠和只读，可接管、处理冲突并立即交还', async ({ page, gateway }, info) => {
  const browserErrors: string[] = []
  page.on('console', (message) => { if (message.type() === 'error') browserErrors.push(message.text()) })
  await openDot(page, gateway)
  const mobile = Boolean(info.project.use.isMobile)
  const toggle = page.getByRole('button', { name: '云电脑', exact: true })
  if (mobile) await expect(toggle).toHaveCount(0)
  else await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  const pane = page.getByRole('dialog', { name: '云电脑' })
  await expect(pane).toHaveCount(0)

  const viewRequest = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/desktop/ticket')
  await openCloudDesktop(page, mobile)
  expect((await viewRequest).request().postDataJSON()).toMatchObject({ mode: 'view' })
  await expect(pane.getByRole('button', { name: '只读查看' })).toHaveAttribute('aria-pressed', 'true')
  await expect(pane.locator('canvas')).toBeVisible()
  await expect(pane.getByText('正在连接云电脑…')).toHaveCount(0)
  await expect.poll(() => pane.locator('canvas').evaluate((canvas: HTMLCanvasElement) =>
    Array.from(canvas.getContext('2d')?.getImageData(0, 0, 1, 1).data ?? []),
  )).toEqual([132, 104, 82, 255])
  if (info.project.use.isMobile) {
    await expect(pane).not.toHaveAttribute('data-inline', 'true')
    await expect(pane).toHaveJSProperty('clientWidth', 390)
    await expect(pane).toHaveJSProperty('clientHeight', 844)
  } else {
    await expect(pane).toHaveAttribute('data-inline', 'true')
    const bounds = await pane.boundingBox()
    const thread = await page.getByRole('main').boundingBox()
    expect(bounds?.x).toBeCloseTo((thread?.x ?? 0) + (thread?.width ?? 0), 0)
    await expect(page.getByRole('textbox', { name: '任务' })).toBeEditable()
  }
  const canvas = pane.locator('canvas')
  const readonly = gateway.screen.connections.at(-1)!
  expect(readonly.updates).toBeGreaterThan(0)
  await canvas.click()
  await canvas.press('a')
  expect(readonly.inputs).toEqual([])
  await page.screenshot({ path: info.outputPath('live-screen.png') })

  const other = 'other-playwright-device'
  const ticket = { method: 'POST', body: { mode: 'takeover', deviceId: other } }
  expect((await gateway.request('desktop/ticket', ticket)).ok).toBe(true)
  const takeover = pane.getByRole('button', { name: '接管操作' })
  await takeover.click()
  await expect(pane.getByRole('alert')).toContainText('云电脑正由其他设备或任务控制')
  await expect(pane.getByRole('button', { name: '只读查看' })).toHaveAttribute('aria-pressed', 'true')
  expect((await gateway.request('desktop/release', { method: 'POST', body: { deviceId: other } })).status).toBe(204)
  await takeover.click()
  await expect(takeover).toHaveAttribute('aria-pressed', 'true')
  await expect(canvas).toBeVisible()
  await expect.poll(() => gateway.screen.connections.at(-1)?.updates ?? 0).toBeGreaterThan(0)
  const control = gateway.screen.connections.at(-1)!
  expect(control).not.toBe(readonly)
  const fluidButton = pane.getByRole('button', { name: '流畅', exact: true })
  const sharpButton = pane.getByRole('button', { name: '清晰', exact: true })
  await expect(fluidButton).toHaveAttribute('aria-pressed', 'true')
  await sharpButton.click()
  await expect(sharpButton).toHaveAttribute('aria-pressed', 'true')
  await expect(fluidButton).toHaveAttribute('aria-pressed', 'false')
  expect(gateway.screen.connections.at(-1)).toBe(control)
  await fluidButton.click()
  await expect(fluidButton).toHaveAttribute('aria-pressed', 'true')
  await canvas.click()
  await canvas.press('a')
  await expect.poll(() => control.inputs).toEqual(expect.arrayContaining([
    { type: 'pointer', buttons: 1, x: expect.any(Number), y: expect.any(Number) },
    { type: 'pointer', buttons: 0, x: expect.any(Number), y: expect.any(Number) },
    { type: 'key', down: true, keysym: 97 },
    { type: 'key', down: false, keysym: 97 },
  ]))
  await expect.poll(() => readonly.closed).toBe(true)
  expect(readonly.inputs).toEqual([])
  expect(gateway.screen.connections.map(({ protocolError }) => protocolError)).toEqual(gateway.screen.connections.map(() => undefined))
  await info.attach('rfb-input', { body: JSON.stringify(gateway.screen.connections), contentType: 'application/json' })
  expect((await gateway.request('desktop/ticket', ticket)).status).toBe(409)
  await pane.getByRole('button', { name: '交还控制' }).click()
  await expect(pane.getByRole('button', { name: '只读查看' })).toHaveAttribute('aria-pressed', 'true')
  expect((await gateway.request('desktop/ticket', ticket)).ok).toBe(true)
  await pane.getByRole('button', { name: '关闭' }).click()
  await expect(pane).toHaveCount(0)
  if (!mobile) await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  expect(browserErrors.filter((message) => message.includes('disconnected RFB object'))).toEqual([])
})

test.describe('Agent 浏览器操作', () => {
  test.use({ desktopBrowser: true, scenario: 'desktop-browser' })

  test('Agent 自动多步操作网页，实时更新画面并释放接管', async ({ page, gateway }, info) => {
    await openDot(page, gateway)
    await expect(page.getByRole('button', { name: '使用云电脑' })).toHaveCount(0)

    const send = page.getByRole('button', { name: '发送', exact: true })
    const input = page.getByRole('textbox', { name: '任务' })
    const approval = page.getByRole('group', { name: '操作确认' })
    expect(await (await gateway.request('primary/bootstrap')).json()).toMatchObject({ pendingPermissions: [] })
    await input.fill('浏览网页并提交表单')
    const post = (response: Response) => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/primary/messages'
    await page.route('**/api/primary/messages', (route) => route.fulfill({
      status: 409, json: { error: '测试发送失败' },
    }), { times: 1 })
    await send.click()
    await expect(page.getByRole('alert')).toContainText('当前状态已更新，请查看后重试')
    await expect(input).toHaveValue('浏览网页并提交表单')
    const [response] = await Promise.all([page.waitForResponse(post), send.click()])
    expect(response.status()).toBe(200)
    expect(response.request().postDataJSON()).toMatchObject({ text: '浏览网页并提交表单' })
    expect(response.request().postDataJSON()).not.toHaveProperty('desktop')
    await gateway.waitForGate('desktop-browser-before-call')
    expect(gateway.browserMcp.calls()).toEqual([])
    await gateway.release('desktop-browser-before-call')
    await gateway.waitForGate('desktop-browser-continue')

    await openCloudDesktop(page, Boolean(info.project.use.isMobile))
    const pane = page.getByRole('dialog', { name: '云电脑' })
    const canvas = pane.locator('canvas')
    const pixel = () => canvas.evaluate((element: HTMLCanvasElement) =>
      [...element.getContext('2d')!.getImageData(0, 0, 1, 1).data])
    await expect(pane.getByText('只读查看：可实时观看 Agent 操作网页', { exact: true })).toBeVisible()
    await expect.poll(pixel).toEqual([132, 104, 82, 255])
    expect(gateway.browserMcp.calls()).toMatchObject([
      { name: 'browser_navigate', arguments: { url: 'http://example.test/form' } },
      { name: 'browser_snapshot' },
      { name: 'browser_type', arguments: { target: 'e2', text: '测试内容' } },
    ])
    await expect(approval).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('desktop-agent-before-click.png') })

    const takeover = pane.getByRole('button', { name: '接管操作' })
    await takeover.click()
    await expect(pane.getByRole('alert')).toContainText('云电脑正由其他设备或任务控制')
    await gateway.release('desktop-browser-continue')
    await expect.poll(pixel).toEqual([26, 174, 117, 255])
    await expect.poll(() => gateway.browserMcp.requests.at(-1)?.method).toBe('DELETE')
    expect(gateway.browserMcp.calls().at(-1)).toEqual({ name: 'browser_click', arguments: { target: 'e3' } })
    await expect(approval).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('desktop-agent-after-click.png') })

    await takeover.click()
    await expect(pane.getByText('你正在控制云电脑：完成后点击「交还控制」', { exact: true })).toBeVisible()
    await expect(takeover).toHaveAttribute('aria-pressed', 'true')
    await page.screenshot({ path: info.outputPath('desktop-human-takeover.png') })
    await pane.getByRole('button', { name: '交还控制' }).click()
    await expect(pane.getByRole('button', { name: '只读查看' })).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(pixel).toEqual([26, 174, 117, 255])
    await pane.getByRole('button', { name: '关闭' }).click()
    await expect(page.getByText('网页操作完成', { exact: false })).toBeVisible()
    await info.attach('browser-mcp-calls', { body: JSON.stringify(gateway.browserMcp.calls()), contentType: 'application/json' })
  })
})
