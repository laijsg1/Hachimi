import { readFile } from 'node:fs/promises'
import { expect } from '@playwright/test'
import { primaryBootstrapSchema, taskThreadSchema, taskThreadListSchema, uploadedAttachmentSchema } from '@hachimi/protocol'
import type { RemoteProfileSecret } from '../src/framework/native/desktop-runtime.ts'
import { acceptConsent, navigate, openDot, pairInSettings, test, waitForConnected } from './fixtures/isolated-gateway.ts'

test.describe('R5 message gestures', () => {
  test.use({ scenario: 'r5-thread-ui' })

  test('opens a browser externally, authenticates a relative report, zooms a thumbnail and pastes mixed text', async ({ page, gateway }, info) => {
    await page.addInitScript(() => {
      window.open = (url?: string | URL, target?: string, features?: string) => {
        Reflect.set(window, 'openedExternal', [String(url), target, features])
        return null
      }
    })
    await openDot(page, gateway)
    const composer = page.getByRole('textbox', { name: '任务' })
    await composer.click()
    const suffix = crypto.randomUUID().slice(0, 8)
    const mixed = '生成链接 ' + suffix
    await composer.evaluate((target, value) => {
      const clipboardData = new DataTransfer()
      clipboardData.setData('text/plain', value)
      clipboardData.setData('text/html', '<b>另一个预览</b>')
      clipboardData.items.add(new File([new Uint8Array([0, 1, 2])], 'preview.png', { type: 'image/png' }))
      target.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }))
    }, mixed)
    await expect(composer).toHaveValue(mixed)
    await expect(page.getByRole('list', { name: '待发送附件' })).toHaveCount(0)
    if (info.project.use.isMobile) await page.getByRole('button', { name: '发送', exact: true }).click()
    else await page.keyboard.press('Enter')
    const originalUrl = page.url()
    const external = page.getByRole('link', { name: '打开参考网页' })
    await external.click()
    expect(await page.evaluate(() => Reflect.get(window, 'openedExternal'))).toEqual([
      'https://example.test/reading', '_blank', 'noopener,noreferrer',
    ])
    await expect(page).toHaveURL(originalUrl)

    const persisted = primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
    const report = persisted.tailMessages.find(({ kind }) => kind === 'worker_result')!
    expect(report.attachments).toHaveLength(1)
    const attachment = report.attachments[0]!
    await page.route('**/api/primary/bootstrap?*', async (route) => {
      const response = await route.fetch()
      const state = await response.json() as { tailMessages: { id: string; text: string }[] }
      const item = state.tailMessages.find(({ id }) => id === report.id)!
      item.text = item.text.replace('(/api/attachments/' + attachment.id + ')', '(./reports/' + attachment.name + ')')
      await route.fulfill({ response, json: state })
    }, { times: 1 })
    await page.reload()
    await waitForConnected(page)
    const download = page.waitForEvent('download')
    const request = page.waitForResponse(gateway.url + attachment.url)
    await page.getByRole('button', { name: '下载报告', exact: true }).click()
    const result = await download
    expect(result.suggestedFilename()).toBe('audit.md')
    expect(await readFile(await result.path(), 'utf8')).toBe('# R5 report\n\nServer-sealed bytes.\n')
    expect((await request).request().headers().authorization).toMatch(/^Bearer /u)
    await expect(page).toHaveURL(originalUrl)

    const file = 'pixel-' + suffix + '.png'
    await page.getByLabel('选择附件').setInputFiles({
      name: file, mimeType: 'image/png',
      buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/5E8AAAAASUVORK5CYII=', 'base64'),
    })
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await page.getByRole('button', { name: '放大 ' + file }).click()
    const lightbox = page.getByRole('dialog', { name: file })
    await expect(lightbox.getByRole('img', { name: file })).toBeVisible()
    await page.screenshot({ path: info.outputPath('r5-lightbox.png') })
    await page.keyboard.press('Escape')
    await expect(lightbox).toHaveCount(0)
    await page.getByRole('button', { name: '放大 ' + file }).click()
    await lightbox.click({ position: { x: 10, y: 50 } })
    await expect(lightbox).toHaveCount(0)
  })

  test('compresses an oversized screenshot before upload', async ({ page, gateway }) => {
    await openDot(page, gateway)
    const uploaded = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/api/attachments'))
    const original = await page.getByLabel('选择附件').evaluate(async (element: HTMLInputElement) => {
      const canvas = document.createElement('canvas')
      canvas.width = 3000
      canvas.height = 1600
      const context = canvas.getContext('2d')!
      const pixels = context.createImageData(canvas.width, canvas.height)
      let seed = 42
      for (let i = 0; i < pixels.data.length; i += 4) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        pixels.data.set([seed >>> 24, (seed >>> 16) & 255, (seed >>> 8) & 255, 255], i)
      }
      context.putImageData(pixels, 0, 0)
      const image = await new Promise<Blob>((resolve) => canvas.toBlob((blob) => resolve(blob!)))
      const transfer = new DataTransfer()
      transfer.items.add(new File([image], 'screenshot.png', { type: 'image/png' }))
      element.files = transfer.files
      element.dispatchEvent(new Event('change', { bubbles: true }))
      return image.size
    })
    const response = await uploaded
    expect(response.ok()).toBe(true)
    const file = uploadedAttachmentSchema.parse(await response.json())
    expect(original).toBeGreaterThan(3 * 1024 * 1024)
    expect(file).toMatchObject({ mediaType: 'image/jpeg', name: 'screenshot.jpg' })
    expect(file.byteSize).toBeLessThanOrEqual(3 * 1024 * 1024)
    expect(file.width).toBeLessThan(3000)
    expect(file.width! / file.height!).toBeCloseTo(3000 / 1600, 2)
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled()
  })

  test('forks once with inherited context, compact pane progress without duplicate ActiveTasks, and Markdown', async ({ page, gateway }, info) => {
    await openDot(page, gateway)
    const primary = page.getByRole('main')
    const draft = primary.getByRole('textbox', { name: '任务' })
    const pane = page.getByRole('region', { name: '子会话', exact: true })
    const taskDraft = pane.getByRole('textbox', { name: '任务' })
    const suffix = crypto.randomUUID().slice(0, 8)
    await expect(page.getByRole('button', { name: '+ 新任务' })).toHaveCount(0)

    await draft.fill('生成链接 ' + suffix)
    if (info.project.use.isMobile) await primary.getByRole('button', { name: '发送', exact: true }).click()
    else await page.keyboard.press('Enter')
    const reply = primary.locator('article').getByRole('link', { name: '打开参考网页' })
    await expect(reply).toBeVisible()
    const source = reply.locator('xpath=ancestor::article')
    const openFork = async () => {
      await source.locator('.thread-bubble').click({ position: { x: 5, y: 5 } })
      await source.getByRole('button', { name: '转入子会话' }).click()
    }
    await openFork()
    await expect(pane.getByRole('button', { name: '直接开始对话', exact: true })).toBeEnabled()
    await expect(pane.getByRole('textbox', { name: '项目目录' })).toBeEditable()
    await expect(taskDraft).toBeFocused()
    await expect(pane.locator('.task-pane-header')).toContainText('资料归档复查')
    expect(taskThreadListSchema.parse(await (await gateway.request('task-threads')).json()).taskThreads).toHaveLength(0)
    const created = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/task-threads')
    await page.keyboard.type('follow up ' + suffix)
    if (info.project.use.isMobile) await pane.getByRole('button', { name: '发送', exact: true }).click()
    else await page.keyboard.press('Enter')
    const createdResponse = await created
    expect(createdResponse.ok()).toBe(true)
    const { sessionId } = taskThreadSchema.parse((await createdResponse.json()).taskThread)
    await gateway.waitForGate('r5-progress')
    await expect(pane.getByRole('button', { name: /^后台进行中/u })).toHaveCount(0)
    await expect(pane.locator('.task-pane-toolbar').getByText('正在读取工作区文件整理内容。', { exact: true })).toBeVisible()
    const composer = pane.locator('form.dot-composer')
    const live = pane.getByRole('status', { name: '助手正在回复' })
    await expect(live.getByRole('list', { name: '执行步骤' })).toHaveText('先核对资料目录。')
    await expect(composer.getByRole('button', { name: '停止', exact: true })).toBeVisible()
    await taskDraft.fill('/')
    const compactOption = pane.getByRole('button', { name: /整理并压缩上下文/u })
    await expect(compactOption).toBeDisabled()
    await expect(compactOption).toContainText('当前任务执行完成后可用')
    await taskDraft.fill('/compact 保留资料')
    await expect(pane.getByRole('button', { name: '发送', exact: true })).toBeDisabled()
    await taskDraft.fill(suffix)
    await expect(pane.getByRole('button', { name: '发送', exact: true })).toBeEnabled()
    await taskDraft.fill('  ')
    await expect(composer.getByRole('button', { name: '停止', exact: true })).toBeEnabled()
    await expect(pane.locator('.task-pane-header')).toContainText('资料归档复查')
    await page.screenshot({ path: info.outputPath('r5-task-progress.png') })
    await gateway.release('r5-progress')
    await gateway.waitForGate('r5-markdown')
    await expect(live.locator('strong')).toHaveText('流式结论')
    await expect(live.getByRole('listitem').filter({ hasText: '第一项检查' })).toBeVisible()
    await expect(live).not.toContainText('**')
    await page.screenshot({ path: info.outputPath('r5-streaming-markdown.png') })
    await gateway.release('r5-markdown')
    await expect(pane.getByRole('list', { name: '消息', exact: true }).getByText('第二项检查')).toBeVisible()
    const details = pane.locator('details').filter({ has: page.getByText('已完成 1 个步骤', { exact: true }) })
    await expect(live).toHaveCount(0)
    await expect(details).toHaveJSProperty('open', false)
    await details.locator('summary').click()
    await expect(details.getByText('先核对资料目录。')).toBeVisible()
    await pane.getByRole('button', { name: '返回主对话' }).click()
    const posts: string[] = []
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/api/task-threads')) posts.push(request.url())
    })
    await openFork()
    await expect(pane.getByText('第二项检查')).toBeVisible()
    expect(posts).toEqual([])
    const threads = taskThreadListSchema.parse(await (await gateway.request('task-threads')).json()).taskThreads
    expect(threads).toHaveLength(1)
    expect(threads.find((thread) => thread.sessionId === sessionId)?.title).toBe('资料归档复查')
  })
})

test.describe('R5 Cloud Desktop', () => {
  test.use({ desktopEnabled: true })

  test.describe('Mac 紧凑布局', () => {
    test.skip(({ isMobile }) => isMobile, 'Mac 紧凑布局')

    test('keeps Cloud Desktop and the task thread within a narrow Mac window', async ({ page, gateway }, info) => {
      const created = await gateway.request('task-threads', {
      method: 'POST', body: { localId: 'compact-cloud', text: '窄窗测试', title: '窄窗子会话' },
    })
    expect(created.status).toBe(200)
    await openDot(page, gateway)
    await page.getByRole('button', { name: '打开子会话 窄窗子会话', exact: true }).click()
    await page.getByRole('button', { name: '云电脑', exact: true }).click()
    const cloud = page.getByRole('dialog', { name: '云电脑' })
    const pane = page.getByRole('region', { name: '子会话', exact: true })
    await page.setViewportSize({ width: 1024, height: 800 })
    await expect(page.getByRole('main')).toHaveCount(0)
    await expect(pane.getByRole('status', { name: '已连接' })).toBeVisible()
    expect((await cloud.boundingBox())!.width + (await pane.boundingBox())!.width).toBeCloseTo(1024, 0)
    expect(await page.locator('html').evaluate((element) => element.scrollWidth)).toBe(1024)
      await page.screenshot({ path: info.outputPath('r5-cloud-compact.png') })
    })
  })

  test.describe('iPhone 触屏接管', () => {
    test.skip(({ isMobile }) => !isMobile, 'iPhone 触屏接管')

    test('forwards soft keyboard characters and control keys to the RFB server', async ({ page, gateway }, info) => {
      await openDot(page, gateway)
    await expect(page.locator('.dot-header').getByRole('button', { name: '云电脑' })).toHaveCount(0)
    await page.getByRole('button', { name: /^Hachimi，设置与管理/u }).click()
    await page.getByRole('dialog', { name: '通用', exact: true }).getByRole('button', { name: '打开云电脑', exact: true }).click()
    const cloud = page.getByRole('dialog', { name: '云电脑' })
    await expect(cloud.getByRole('button', { name: '唤起键盘' })).toHaveCount(0)
    await cloud.getByRole('button', { name: '接管操作' }).click()
    await cloud.getByRole('button', { name: '唤起键盘' }).tap()
    await expect(cloud.getByRole('textbox', { name: '云电脑键盘' })).toBeFocused()
    await page.keyboard.type('aZ')
    await page.keyboard.insertText('中')
    await page.keyboard.press('Backspace')
    await page.keyboard.press('Enter')
    const keys = [97, 90, 0x01004e2d, 0xff08, 0xff0d]
    await expect.poll(() => gateway.screen.connections.at(-1)?.inputs).toEqual(keys.flatMap((keysym) => [
      { type: 'key', keysym, down: true }, { type: 'key', keysym, down: false },
    ]))
    await page.keyboard.press('Control+Shift+k')
    await expect(cloud).toBeVisible()
    await expect(page.getByRole('region', { name: '子会话', exact: true })).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('r5-cloud-keyboard.png') })
      await info.attach('rfb-keys', { body: JSON.stringify(gateway.screen.connections.at(-1)?.inputs), contentType: 'application/json' })
    })
  })
})

test.describe('Mac VPS 配置', () => {
  test.skip(({ isMobile }) => isMobile, 'Mac VPS 配置')

  test('VPS provisioning and redemption survive Settings dismissal', async ({ page, gateway }, info) => {
    const { pairing } = await gateway.createPairing({ label: 'R5 background VPS', role: 'owner' })
  await page.addInitScript((bundle) => {
    let profile: RemoteProfileSecret | null = null
    localStorage.setItem('hachimi.preferences', JSON.stringify({ runtimeMode: 'remote' }))
    window.__HACHIMI_DESKTOP_RUNTIME__ = {
      isDesktop: true,
      async startLocalGateway() { throw new Error('未在本机模式') },
      async stopLocalGateway() {},
      async getLocalGatewayStatus() { return null },
      async readRemoteProfile() { return profile },
      async writeRemoteProfile(next) { profile = next },
      async deleteRemoteProfile() { profile = null },
      async openExternalUrl() {},
      async provisionVps(_input, progress) {
        progress('installing')
        await new Promise<void>((resolve) => { Reflect.set(window, 'finishProvision', resolve) })
        return bundle
      },
    }
  }, pairing)
  await page.goto('/')
  await acceptConsent(page)
  await page.getByRole('button', { name: '立即配对' }).click()
  const settings = page.getByRole('dialog', { name: '通用' })
  const close = settings.getByRole('button', { name: '关闭', exact: true })
  await settings.getByLabel('VPS IP / 主机').fill('vps.example')
  await settings.getByLabel('SSH 密钥路径').fill('/tmp/fixture.pem')
  await settings.getByRole('button', { name: '自动配置并连接' }).click()
  await expect(settings.getByRole('status', { name: '' }).getByText('正在部署 Hachimi')).toBeVisible()
  await close.click()
  await expect(settings).toHaveCount(0)
  await navigate(page, '通用')
  await expect(settings.getByText('正在部署 Hachimi')).toBeVisible()
  await page.screenshot({ path: info.outputPath('r5-provision-reopened.png') })
  await close.click()
  await page.evaluate(() => (Reflect.get(window, 'finishProvision') as () => void)())
  await waitForConnected(page)
  await navigate(page, '通用')
    await expect(settings.getByText('R5 background VPS', { exact: true })).toBeVisible()
  })
})

test('pauses, resumes, trial-runs and deletes reminders and routines', async ({ page, gateway }) => {
  await openDot(page, gateway)
  const { session } = primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
  const schedule = { expression: '31 8 * * *', timeZone: 'Asia/Shanghai' }
  const suffix = crypto.randomUUID().slice(0, 8)
  const reminder = '提醒 ' + suffix
  const routine = '例程 ' + suffix
  expect((await gateway.request('reminders', { method: 'POST', body: { ...schedule, sessionId: session.id, message: reminder } })).status).toBe(201)
  expect((await gateway.request('routines', { method: 'POST', body: { ...schedule, name: routine, prompt: '验证调度' } })).status).toBe(201)
  await navigate(page, '自动化')
  const dialog = page.getByRole('dialog', { name: '自动化', exact: true })
  for (const name of [reminder, routine]) {
    const entry = dialog.getByRole('list', { name: '自动化列表' }).locator(':scope > li').filter({ has: page.getByRole('heading', { name, exact: true }) })
    await entry.getByRole('button', { name: '暂停', exact: true }).click()
    await expect(entry).toContainText('已暂停')
    await entry.getByRole('button', { name: '试跑', exact: true }).click()
    await expect(entry).toContainText(name === reminder ? '提醒已发送' : '已提交试跑')
    await entry.getByRole('button', { name: '恢复', exact: true }).click()
    await expect(entry).toContainText('已启用')
    await entry.getByRole('button', { name: '删除', exact: true }).click()
    await expect(entry).toHaveCount(0)
  }
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page.getByRole('list', { name: '消息' }).getByText(reminder, { exact: true })).toBeVisible()
})

test('forgets a memory card over HTTP and WS and confirms paired-device revocation', async ({ page, context, gateway }, info) => {
  const wire: string[] = []
  page.on('websocket', (socket) => socket.on('framereceived', ({ payload }) => wire.push(payload.toString())))
  await openDot(page, gateway)
  const peer = await context.newPage()
  await peer.goto('/')
  await waitForConnected(peer)
  await navigate(page, '记忆')
  await navigate(peer, '记忆')
  const memory = page.getByRole('dialog', { name: '记忆' })
  const peerMemory = peer.getByRole('dialog', { name: '记忆' })
  await expect(memory.getByText('暂无记忆')).toBeVisible()
  const admitted = await gateway.request('primary/messages', { method: 'POST', body: { localId: crypto.randomUUID(), text: '我偏好乌龙茶' } })
  expect(admitted.ok).toBe(true)
  const item = memory.getByRole('listitem').filter({ hasText: '乌龙茶' })
  await expect(item).toBeVisible()
  await expect(peerMemory.getByText('乌龙茶', { exact: true })).toBeVisible()
  wire.length = 0
  await peer.route('**/api/memory?*', (route) => route.abort())
  const deleted = page.waitForResponse((response) => response.request().method() === 'DELETE' && response.url().includes('/api/memory/items/'))
  await item.getByRole('button', { name: '忘掉', exact: true }).click()
  expect((await deleted).ok()).toBe(true)
  await expect(item).toHaveCount(0)
  await expect(peerMemory.getByText('乌龙茶', { exact: true })).toHaveCount(0)
  await expect.poll(() => wire.some((frame) => frame.includes('"type":"memory.updated"'))).toBe(true)
  await peer.close()

  const invite = await gateway.createPairing({ label: 'R5 guest', role: 'device' })
  const isolated = await context.browser()!.newContext({ baseURL: info.project.use.baseURL })
  try {
    const guest = await isolated.newPage()
    await guest.goto('/')
    await acceptConsent(guest)
    await guest.getByRole('button', { name: '立即配对' }).click()
    const manual = guest.getByRole('button', { name: '使用配对码' })
    if (await manual.isVisible()) await manual.click()
    await guest.getByRole('textbox', { name: '设备名称' }).fill('R5 guest')
    await pairInSettings(guest, invite.pairing)
    await memory.getByRole('navigation', { name: '管理分类' }).getByRole('button', { name: '通用' }).click()
    const devices = page.getByRole('region', { name: '已配对设备' })
    const guestRow = devices.getByRole('listitem').filter({ hasText: 'R5 guest' })
    const guestDevice = guestRow.getByRole('button', { name: /^撤销 /u })
    const requests: string[] = []
    page.on('request', (request) => { if (request.method() === 'DELETE' && request.url().includes('/api/devices/')) requests.push(request.url()) })
    await guestDevice.click()
    await expect(guestRow.getByRole('button', { name: '确认撤销' })).toBeVisible()
    expect(requests).toEqual([])
    await page.screenshot({ path: info.outputPath('r5-revoke-confirmation.png') })
    await guestRow.getByRole('button', { name: '取消', exact: true }).click()
    await guestDevice.click()
    await guestRow.getByRole('button', { name: '确认撤销' }).click()
    await expect(guestRow).toHaveCount(0)
    expect(requests).toHaveLength(1)
    await expect(guest.getByText('设备授权已失效，请重新配对', { exact: true }).first()).toBeVisible()
  } finally { await isolated.close() }
})
