import { expect } from '@playwright/test'
import { memoryStateSchema, wsFrameV2Schema } from '@hachimi/protocol'
import { navigate, openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'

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
  await openDot(page, gateway.url)
  await navigate(page, '记忆')
  const dialog = page.getByRole('dialog', { name: '记忆', exact: true })
  const soul = dialog.getByRole('textbox', { name: 'SOUL.md 内容' })
  const save = dialog.getByRole('button', { name: '保存记忆' })
  await expect(soul).toBeVisible()
  await expect.poll(() => soul.evaluate((editor) => editor.getBoundingClientRect().height)).toBeGreaterThanOrEqual(240)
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
  await openDot(page, gateway.url)
  await expect(page.getByRole('button', { name: '云电脑', exact: true })).toHaveCount(0)
  const html = page.locator('html')
  await expect(html).toHaveAttribute('data-theme', 'dark')
  const rail = page.getByRole('navigation', { name: '工作台导航' })
  const menu = page.getByRole('button', { name: '打开导航' })
  const mobile = await menu.isVisible()
  if (mobile) await menu.click()
  else {
    await expect(rail).toHaveCSS('width', '64px')
    const expand = page.getByRole('button', { name: '展开导航' })
    await expand.click()
    await expect(rail).toHaveCSS('width', '180px')
    await page.getByRole('button', { name: '收起导航' }).click()
    expect(await rail.evaluate((element) => element.getBoundingClientRect().bottom)).toBe(800)
  }
  await expect(rail.getByRole('button', { name: '对话', exact: true })).toHaveAttribute('aria-current', 'page')
  await rail.getByRole('button', { name: '设置', exact: true }).click()

  const dialog = page.getByRole('dialog')
  const sections = dialog.getByRole('navigation', { name: '管理分类' })
  const general = sections.getByRole('button', { name: '通用' })
  await expect(general).toHaveAttribute('aria-current', 'page')
  await expect(dialog.getByRole('region', { name: '外观主题' })).toBeVisible()
  const darkAlpha = await dialog.evaluate((element) => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Canvas unavailable')
    context.fillStyle = getComputedStyle(element).backgroundColor
    context.fillRect(0, 0, 1, 1)
    return (context.getImageData(0, 0, 1, 1).data[3] ?? 0) / 255
  })
  expect(darkAlpha).toBe(1)

  const originalDialog = await dialog.elementHandle()
  for (const section of ['自动化', '应用', '保险库', '记忆', '通用']) {
    const entry = sections.getByRole('button', { name: section, exact: true })
    await entry.click()
    await expect(entry).toHaveAttribute('aria-current', 'page')
    await expect(dialog).toHaveAccessibleName(section)
    expect(await originalDialog.evaluate((element) => element === document.querySelector('dialog[open]'))).toBe(true)
    if (!mobile) {
      const label = section === '通用' ? '设置' : section
      await expect(page.locator('.workbench-nav [aria-current="page"]')).toHaveAttribute('aria-label', label)
    }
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
        ['--dot-user-foreground', '--dot-user'], ['--destructive', '--secondary'], ['--destructive', '--card'])
      return pairs.map(([text, surface]) => {
        const values = [luminance(text), luminance(surface)]
        return { text, surface, ratio: (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05) }
      })
    })
    expect(ratios.filter(({ ratio }) => ratio < 4.5)).toEqual([])
  }

  for (const [label, theme] of [['浅色', 'light'], ['深色', 'dark']] as const) {
    await page.getByRole('button', { name: label, exact: true }).click()
    await expect(html).toHaveAttribute('data-theme', theme)
    await verifyContrast()
    await page.screenshot({ path: info.outputPath(theme + '.png') })
  }
  await page.emulateMedia({ colorScheme: 'light' })
  await page.reload()
  await waitForConnected(page)
  await expect(html).toHaveAttribute('data-theme', 'dark')
  await navigate(page, '设置')
  await expect(dialog.getByRole('region', { name: '外观主题' })).toBeVisible()
  await page.getByRole('button', { name: '跟随系统' }).click()
  await expect(html).toHaveAttribute('data-theme', 'light')
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(html).toHaveAttribute('data-theme', 'dark')
})

test('模型与思考档位只在协商后显示，且更新由网关持久化', async ({ page, gateway }) => {
  await openDot(page, gateway.url)
  const model = page.getByRole('button', { name: '模型', exact: true })
  const thought = page.getByRole('button', { name: '思考档位', exact: true })
  await expect(model).toHaveCount(0)
  await expect(thought).toHaveCount(0)
  await page.getByRole('textbox', { name: '任务' }).fill('获取协商配置')
  await page.getByRole('button', { name: '发送' }).click()
  await expect(model).toBeVisible()
  await expect(thought).toBeVisible()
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
})
