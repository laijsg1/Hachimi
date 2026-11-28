import { writeFile } from 'node:fs/promises'
import { expect } from '@playwright/test'
import { memoryStateSchema, wsFrameV2Schema } from '@hachimi/protocol'
import { expectPairingOnly, navigate, openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'

test('记忆支持实时更新，以及保留草稿的 409 恢复', async ({ page, context, gateway }, info) => {
  let holdMemory = false
  await page.routeWebSocket('**/ws?*', (socket) => {
    const server = socket.connectToServer()
    server.onMessage((message) => {
      if (holdMemory && typeof message === 'string') {
        const frame = wsFrameV2Schema.safeParse(JSON.parse(message))
        if (frame.data?.type === 'memory.updated') return
      }
      socket.send(message)
    })
  })
  await openDot(page, gateway)
  await navigate(page, '记忆')
  const dialog = page.getByRole('dialog', { name: '记忆', exact: true })
  const soul = dialog.getByRole('textbox', { name: 'SOUL.md 内容' })
  const save = dialog.getByRole('button', { name: '保存记忆' })
  await expect(dialog.locator('[data-pixel="reading"]')).toBeVisible()
  await expect(soul).toBeVisible()
  await expect.poll(() => soul.evaluate((editor) => editor.getBoundingClientRect().height)).toBeGreaterThanOrEqual(320)
  await soul.fill('记住资料出处。')
  await save.click()
  await expect(save).toBeDisabled()
  await expect(dialog.getByRole('status')).toHaveText('已保存')

  const peer = await context.newPage()
  await peer.goto('/')
  await waitForConnected(peer)
  await navigate(peer, '记忆')
  const peerSoul = peer.getByRole('textbox', { name: 'SOUL.md 内容' })
  await expect(peerSoul).toHaveValue('记住资料出处。')
  await peerSoul.fill('核对来源和发布日期。')
  await peer.getByRole('button', { name: '保存记忆' }).click()
  await expect(soul).toHaveValue('核对来源和发布日期。')

  holdMemory = true
  await soul.fill('本地草稿保留到手动重载。')
  const memory = memoryStateSchema.parse(await (await gateway.request('memory')).json())
  const revision = memory.docs.find(({ key }) => key === 'soul')?.revision
  const changed = await gateway.request('memory/soul', {
    method: 'PATCH', body: { expectedRevision: revision, content: '外部更新后的记忆。' },
  })
  expect(changed.ok).toBe(true)
  const conflict = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/memory/soul'
    && response.request().method() === 'PATCH')
  await save.click()
  expect((await conflict).status()).toBe(409)
  await expect(dialog.getByRole('alert')).toContainText('这个文件已在其他位置更新')
  await expect(soul).toHaveValue('本地草稿保留到手动重载。')
  await page.screenshot({ path: info.outputPath('memory-conflict.png') })
  await dialog.getByRole('button', { name: '重新加载' }).click()
  await expect(soul).toHaveValue('外部更新后的记忆。')
  await soul.fill('合并后的记忆。')
  await save.click()
  await expect(save).toBeDisabled()
  await expect(dialog.getByRole('status')).toHaveText('已保存')
  await page.screenshot({ path: info.outputPath('memory-saved.png') })
  await dialog.getByRole('button', { name: 'USER.md', exact: true }).click()
  await expect(dialog.getByRole('textbox', { name: 'USER.md 内容' })).toBeEditable()
  await dialog.getByRole('button', { name: 'MEMORY.md', exact: true }).click()
  await expect(dialog.getByRole('textbox', { name: 'MEMORY.md 内容' })).toBeEditable()
  holdMemory = false
  await page.reload()
  await waitForConnected(page)
  await navigate(page, '记忆')
  await expect(soul).toHaveValue('合并后的记忆。')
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
    await expect(dialog.locator('.theme-picker-value')).toHaveText(theme === 'light' ? '浅色' : '深色')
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

test('首条消息发送前即可选择模型和思考档位，且更新由网关持久化', async ({ page, gateway }, info) => {
  await openDot(page, gateway)
  const model = page.getByRole('button', { name: '模型', exact: true })
  const thought = page.getByRole('button', { name: '思考档位', exact: true })
  await expect(model).toHaveAccessibleDescription('gemini-4-hydrogen')
  await expect(thought).toHaveAccessibleDescription('medium')
  await page.screenshot({ path: info.outputPath('composer-before-first-turn.png') })
  await model.click()
  await expect(model).toHaveAttribute('aria-expanded', 'true')
  await thought.click()
  await expect(model).toHaveAttribute('aria-expanded', 'false')
  await expect(thought).toHaveAttribute('aria-expanded', 'true')
  const thoughtBox = await thought.boundingBox()
  const thoughtMenuBox = await page.getByRole('listbox', { name: '思考档位' }).boundingBox()
  expect(thoughtBox).not.toBeNull()
  expect(thoughtMenuBox).not.toBeNull()
  expect(Math.abs(thoughtMenuBox!.x - thoughtBox!.x)).toBeLessThanOrEqual(2)
  expect(thoughtMenuBox!.x + thoughtMenuBox!.width).toBeLessThanOrEqual(page.viewportSize()!.width - 6)
  await thought.click()
  await expect(thought).toHaveAttribute('aria-expanded', 'false')
  for (const [selector, key, value] of [
    [model, 'model', 'gemini-3.8-flash'], [thought, 'thoughtLevel', 'high'],
  ] as const) {
    const patch = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/primary/config'
      && response.request().method() === 'PATCH')
    await selector.click()
    await page.getByRole('option', { name: value, exact: true }).click()
    const response = await patch
    expect(response.ok()).toBe(true)
    expect(response.request().postDataJSON()).toEqual({ [key]: value })
    await expect(selector).toHaveAccessibleDescription(value)
  }
  await page.reload()
  await waitForConnected(page)
  await expect(model).toHaveAccessibleDescription('gemini-3.8-flash')
  await expect(thought).toHaveAccessibleDescription('high')
  expect(await (await gateway.request('primary/bootstrap')).json()).toMatchObject({ tailMessages: [], activeTasks: [] })
  await page.screenshot({ path: info.outputPath('composer-settings-persisted.png') })
})

test('Mac 应用的设置遮罩覆盖顶边，标题栏留出交通灯和拖动空间', async ({ page, browserName }, info) => {
  test.skip(info.project.name.startsWith('iPhone') || browserName !== 'chromium', 'Mac 客户端布局')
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
  const header = page.locator('.dot-header')
  await expect(header).toHaveAttribute('data-tauri-drag-region', 'deep')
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
