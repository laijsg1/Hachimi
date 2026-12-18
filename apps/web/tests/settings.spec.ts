import type { Gateway } from './fixtures/isolated-gateway.ts'
import { writeFile } from 'node:fs/promises'
import { expect } from '@playwright/test'
import { sendChat } from './fixtures/broker-chat.ts'
import { acceptConsent, expectPairingOnly, navigate, openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'


async function sendAndReview(page: Parameters<typeof sendChat>[0], gateway: Gateway, text: string) {
  await sendChat(page, text)
  await expect.poll(async () => {
    const response = await gateway.request('memory/consolidate', { method: 'POST' })
    const { result } = await response.json()
    return result.reviewed
  }, { timeout: 15_000 }).toBeGreaterThan(0)
}

test('记忆面板分类和内容随对话实时更新', async ({ page, context, gateway }, info) => {
  await openDot(page, gateway)
  const capRes = await gateway.request('v2/capabilities?waitForModels=0&memoryConsolidationV1=1')
  expect((await capRes.json() as { memoryConsolidationEnabled?: boolean }).memoryConsolidationEnabled).toBe(true)
  await navigate(page, '记忆')
  const dialog = page.getByRole('dialog', { name: '记忆', exact: true })
  await expect(dialog.getByRole('textbox')).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: '保存记忆' })).toHaveCount(0)
  await expect(dialog).not.toContainText(/\.md/u)
  await expect(dialog.getByText('通过对话记录记忆。忘掉一条记忆会同时清除它的历史版本。')).toBeVisible()
  for (const name of ['全部', '偏好与风格', '长期笔记']) {
    await expect(dialog.getByRole('button', { name, exact: true })).toBeVisible()
  }
  await expect(dialog.getByRole('status')).toHaveText('暂无记忆')
  for (const [name, limit] of [['偏好与风格', '3584'], ['长期笔记', '7168']]) {
    await expect(dialog.getByRole('progressbar', { name })).toHaveAttribute('aria-valuetext', '0 / ' + limit + ' B（0%）')
  }
  const consolidate = dialog.getByRole('button', { name: '立即整理' })
  await page.route('**/api/memory/consolidate', route => route.fulfill({ status: 503 }), { times: 1 })
  await consolidate.click()
  await expect(dialog.getByRole('alert')).toContainText('无法整理记忆')
  const pending = page.waitForRequest('**/api/memory/consolidate')
  let resume!: () => void
  const pause = new Promise<void>(resolve => { resume = resolve })
  await page.route('**/api/memory/consolidate', async route => { await pause; await route.continue() }, { times: 1 })
  await consolidate.click()
  await pending
  try { await expect(dialog.getByRole('button', { name: '整理中…' })).toBeDisabled() }
  finally { resume() }
  await expect(dialog.getByText(/^上次整理/u)).toBeVisible()
  await expect(consolidate).toBeEnabled()
  await page.screenshot({ path: info.outputPath('memory-empty.png') })
  await page.route('**/api/memory?*', (route) => route.abort())

  const peer = await context.newPage()
  await peer.goto('/')
  await waitForConnected(peer)
  await sendAndReview(peer, gateway, '记住项目：青禾')
  await expect(dialog.getByText('项目：青禾', { exact: true })).toBeVisible()
  await sendAndReview(peer, gateway, '以后请先给结论')
  await expect(dialog.getByText('先给结论', { exact: true })).toBeVisible()
  await sendAndReview(peer, gateway, '我偏好乌龙茶')
  await expect(dialog.getByText('乌龙茶', { exact: true })).toBeVisible()
  if (info.project.use.isMobile) expect(page.viewportSize()).toEqual({ width: 390, height: 844 })
  expect(await dialog.locator('.drawer-content').evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
  await expect(dialog.getByRole('progressbar', { name: '长期笔记' })).not.toHaveAttribute('value', '0')
  await page.screenshot({ path: info.outputPath('memory-remembered.png') })

  await dialog.getByRole('button', { name: '偏好与风格' }).click()
  await expect(dialog.getByText('先给结论', { exact: true })).toBeVisible()
  await expect(dialog.getByText('项目：青禾', { exact: true })).toHaveCount(0)
  await expect(dialog.getByText('乌龙茶', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: '长期笔记' }).click()
  await expect(dialog.getByText('项目：青禾', { exact: true })).toBeVisible()
  await sendAndReview(peer, gateway, '忘掉项目')
  await expect(dialog.getByRole('status')).toHaveText('暂无记忆')
  await page.screenshot({ path: info.outputPath('memory-forgotten.png') })

  await page.unroute('**/api/memory?*')
  await page.reload()
  await waitForConnected(page)
  await navigate(page, '记忆')
  await expect(dialog.getByText('先给结论', { exact: true })).toBeVisible()
  await expect(dialog.getByText('项目：青禾', { exact: true })).toHaveCount(0)
  await peer.close()
})

test('浅色、深色和跟随系统生效、持久化并达到文本对比度', async ({ page, gateway }, info) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await openDot(page, gateway)
  await expect(page.getByRole('button', { name: '云电脑', exact: true })).toHaveCount(0)
  const html = page.locator('html')
  await expect(html).toHaveAttribute('data-theme', 'dark')
  const mobile = Boolean(info.project.use.isMobile)
  await expect(page.getByRole('navigation')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /打开导航|展开导航|收起导航/ })).toHaveCount(0)
  const pill = page.getByRole('button', { name: /^Hachimi，设置与管理/ })
  const pillBox = await pill.boundingBox()
  expect(pillBox?.height).toBe(36)
  expect((pillBox?.x ?? 0) + (pillBox?.width ?? 0) / 2).toBeCloseTo((page.viewportSize()?.width ?? 0) / 2, 0)
  await pill.click()

  const dialog = page.getByRole('dialog')
  const sections = dialog.getByRole('navigation', { name: '管理分类' })
  const general = sections.getByRole('button', { name: '通用' })
  await expectPairingOnly(dialog)
  await expect(dialog.getByRole('region', { name: '远程配对' }).getByRole('button', { name: '取消配对' })).toBeVisible()
  await expect(dialog.getByRole('region', { name: '工作台能力' })).toHaveCount(0)
  await expect(general).toHaveAttribute('aria-current', 'page')
  await expect(dialog.getByRole('region', { name: '外观' })).toBeVisible()
  await expect.poll(() => dialog.boundingBox()).toMatchObject(mobile
    ? { x: 0, y: 0, width: 390, height: 844 }
    : { x: 220, y: 90, width: 840, height: 620 })
  await expect(dialog).toHaveCSS('background-color', 'rgb(27, 27, 30)')
  await expect(dialog.locator('.settings-group').first()).toHaveCSS('background-color', 'rgb(27, 27, 30)')
  await expect(sections).toHaveCSS('background-color', mobile ? 'rgb(34, 34, 38)' : 'rgb(22, 22, 25)')

  const originalDialog = await dialog.elementHandle()
  for (const section of ['账号', '自动化', '应用', '保险库', '记忆', '通用']) {
    const entry = sections.getByRole('button', { name: section, exact: true })
    await entry.click()
    await expect(entry).toHaveAttribute('aria-current', 'page')
    await expect(dialog).toHaveAccessibleName(section)
    expect(await originalDialog.evaluate((element) => element === document.querySelector('dialog[open]'))).toBe(true)
    await expect(dialog).not.toContainText('#1530')
    expect(await sections.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0)
    expect(await dialog.locator('.drawer-content').evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0)
    expect(await html.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    const dialogBox = await dialog.boundingBox()
    expect(dialogBox).not.toBeNull()
    if (mobile) expect(dialogBox!.width).toBeLessThanOrEqual(391)
    else expect(dialogBox!.width).toBeLessThanOrEqual(840)
  }

  async function verifyContrast() {
    const ratios = await html.evaluate((element) => {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 1
      const context = canvas.getContext('2d', { willReadFrequently: true })
      if (!context) throw new Error('Canvas unavailable')
      const style = getComputedStyle(element)
      function luminance(token: string) {
        if (!context) throw new Error('Canvas unavailable')
        context.clearRect(0, 0, 1, 1)
        context.fillStyle = style.getPropertyValue(token).trim()
        context.fillRect(0, 0, 1, 1)
        const px = context.getImageData(0, 0, 1, 1).data
        const linear = Array.from(px.slice(0, 3), (value) => {
          const channel = value / 255
          return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
        })
        return linear.reduce((sum, channel, index) => sum + channel * ([0.2126, 0.7152, 0.0722][index] ?? 0), 0)
      }
      const surfaces = ['--background', '--card', '--secondary', '--accent', '--dot-sidebar']
      const pairs = surfaces.flatMap((surface) => ['--foreground', '--muted-foreground'].map((text) => [text, surface] as const))
      pairs.push(['--primary', '--primary-foreground'], ['--destructive', '--background'], ['--primary', '--background'],
        ['--timestamp', '--background'], ['--dot-user-foreground', '--dot-user'], ['--destructive', '--secondary'], ['--destructive', '--card'])
      pairs.push(['--pixel-edge', '--background'], ['--pixel-edge', '--card'], ['--pixel-ink', '--pixel-fur'])
      return pairs.map(([text, surface]) => {
        const values = [luminance(text), luminance(surface)]
        return { text, surface, ratio: (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05) }
      })
    })
    expect(ratios.filter(({ ratio }) => ratio < 4.5)).toEqual([])
    return ratios
  }

  for (const theme of ['light', 'dark'] as const) {
    const picker = dialog.getByRole('combobox', { name: '主题' })
    await expect(picker).toHaveCSS('opacity', '0')
    await picker.selectOption(theme)
    await expect(html).toHaveAttribute('data-theme', theme)
    await expect(picker.locator('..').locator('.theme-picker-value')).toHaveText(theme === 'light' ? '浅色' : '深色')
    const ratios = await verifyContrast()
    await writeFile(info.outputPath(theme + '-contrast.json'), JSON.stringify(ratios, null, 2))
    await page.screenshot({ path: info.outputPath(theme + '.png') })
  }
  await page.emulateMedia({ colorScheme: 'light' })
  await page.reload()
  await waitForConnected(page)
  await expect(html).toHaveAttribute('data-theme', 'dark')
  await navigate(page, '通用')
  await expect(dialog.getByRole('region', { name: '外观' })).toBeVisible()
  await dialog.getByRole('combobox', { name: '主题' }).selectOption('system')
  await expect(html).toHaveAttribute('data-theme', 'light')
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(html).toHaveAttribute('data-theme', 'dark')
})

test('子会话可切换自动与锁定模型，刷新保留配置，主对话不展示模型选择器', async ({ page, gateway }, info) => {
  const capabilities = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/v2/capabilities')
  const modelCapabilities = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/v2/model-capabilities')
  await openDot(page, gateway)
  expect(new URL((await capabilities).url()).searchParams.get('waitForModels')).toBe('0')
  expect((await modelCapabilities).method()).toBe('GET')
  const primary = page.getByRole('main')
  await expect(primary.getByRole('button', { name: '模型', exact: true })).toHaveCount(0)
  await expect(primary.getByRole('button', { name: '思考档位', exact: true })).toHaveCount(0)

  const created = await gateway.request('task-threads', {
    method: 'POST', body: { localId: 'settings-thread-config', text: '配置子会话模型', title: '模型设置测试' },
  })
  expect(created.status).toBe(200)
  const { taskThread } = await created.json() as { taskThread: { sessionId: string; title: string } }
  await primary.getByRole('button', { name: '打开子会话 ' + taskThread.title }).click()
  const threadPane = page.getByRole('region', { name: '子会话', exact: true })
  const model = threadPane.getByRole('button', { name: '模型', exact: true })
  const thought = threadPane.getByRole('button', { name: '思考档位', exact: true })
  await expect(model).toHaveAccessibleDescription('自动（自适配）')
  await expect(thought).toHaveAccessibleDescription('自动（自适配）', { timeout: 15_000 })
  await expect(thought).toBeEnabled({ timeout: 15_000 })
  await model.click()
  await expect(model).toHaveAttribute('aria-expanded', 'true')
  await thought.click()
  await expect(model).toHaveAttribute('aria-expanded', 'false')
  await expect(thought).toHaveAttribute('aria-expanded', 'true')
  const thoughtBox = await thought.boundingBox()
  const thoughtMenuBox = await threadPane.getByRole('listbox', { name: '思考档位' }).boundingBox()
  expect(thoughtBox).not.toBeNull()
  expect(thoughtMenuBox).not.toBeNull()
  expect(Math.abs(thoughtMenuBox!.x - thoughtBox!.x)).toBeLessThanOrEqual(2)
  expect(thoughtMenuBox!.x + thoughtMenuBox!.width).toBeLessThanOrEqual(page.viewportSize()!.width - 6)
  await thought.click()
  await expect(thought).toHaveAttribute('aria-expanded', 'false')

  async function select(button: typeof model, label: string, body: object, mode: string) {
    const responsePromise = page.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/task-threads/${taskThread.sessionId}/config`
      && response.request().method() === 'PATCH')
    await button.click()
    if (button === model) await expect(threadPane.getByRole('listbox', { name: '模型' }).getByRole('option').first()).toHaveText('自动（自适配）')
    await threadPane.getByRole('option', { name: label, exact: true }).click()
    const response = await responsePromise
    expect(response.ok()).toBe(true)
    expect(response.request().postDataJSON()).toEqual(body)
    expect((await response.json()).taskThread.config).toMatchObject({ routingMode: mode })
    await expect(button).toHaveAccessibleDescription(label)
  }

  await page.screenshot({ path: info.outputPath('routing-auto-initial.png') })
  await select(thought, 'high', { thoughtLevel: 'high' }, 'pinned')
  await expect(model).toHaveAccessibleDescription('gemini-4-hydrogen')
  await select(model, 'gemini-4-neon', { model: 'gemini-4-neon', routingMode: 'pinned' }, 'pinned')
  await page.reload()
  await waitForConnected(page)
  await primary.getByRole('button', { name: '打开子会话 ' + taskThread.title }).click()
  await expect(model).toHaveAccessibleDescription('gemini-4-neon')
  await page.screenshot({ path: info.outputPath('routing-pinned-reloaded.png') })
  await select(model, '自动（自适配）', { routingMode: 'auto' }, 'auto')
  await expect(thought).toHaveAccessibleDescription('自动（自适配）')
  await page.reload()
  await waitForConnected(page)
  await primary.getByRole('button', { name: '打开子会话 ' + taskThread.title }).click()
  await expect(model).toHaveAccessibleDescription('自动（自适配）')
  expect(await (await gateway.request(`task-threads/${taskThread.sessionId}/bootstrap?taskThreadsV2=1`)).json()).toMatchObject({
    taskThread: { config: { routingMode: 'auto' } },
  })
  await page.screenshot({ path: info.outputPath('routing-auto-reloaded.png') })
})

test.describe('Mac 客户端窗口与设置遮罩布局', () => {
  test.skip(({ isMobile, browserName }) => isMobile || browserName !== 'chromium', 'Mac 客户端布局')

  test('Mac 应用的设置遮罩覆盖顶边，标题栏留出交通灯和拖动空间', async ({ page }, info) => {
    await page.addInitScript(() => {
    localStorage.setItem('hachimi.preferences', JSON.stringify({ runtimeMode: 'remote' }))
    window.__HACHIMI_DESKTOP_RUNTIME__ = {
      isDesktop: true,
      async startLocalGateway() { throw new Error('测试只检查窗口布局') },
      async stopLocalGateway() {},
      async getLocalGatewayStatus() { return null },
      async readRemoteProfile() { return null },
      async writeRemoteProfile() {},
      async deleteRemoteProfile() {},
      async openExternalUrl() {},
    }
  })
  await page.goto('/')
  await acceptConsent(page)
  const header = page.locator('.dot-header')
  await expect(header.locator('.header-drag-zone')).toHaveAttribute('data-tauri-drag-region', 'true')
  await expect(header.locator('[data-tauri-drag-region] button, button[data-tauri-drag-region]')).toHaveCount(0)
  await expect(header).toHaveCSS('padding-inline-start', '76px')
  await expect(header).toHaveCSS('pointer-events', 'auto')
  for (const width of [1280, 420]) {
    await page.setViewportSize({ width, height: 800 })
    await navigate(page, '通用')
    const dialog = page.getByRole('dialog', { name: '通用', exact: true })
    await expect(dialog).toBeVisible()
    const backdrop = await dialog.evaluate((element) => {
      const style = getComputedStyle(element, '::backdrop')
      return { position: style.position, inset: style.inset, color: style.backgroundColor }
    })
    expect(backdrop).toMatchObject({ position: 'fixed', inset: '0px' })
    expect(backdrop.color).not.toBe('rgba(0, 0, 0, 0)')
    if (width === 420) await expect(dialog.locator('.drawer-header')).toHaveCSS('padding-inline-start', '76px')
    await page.screenshot({ path: info.outputPath('mac-settings-overlay-' + width + '.png'), animations: 'disabled' })
      await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    }
  })
})
