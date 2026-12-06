import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { desktopViewsResponseSchema } from '@hachimi/protocol'
import { expect } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import { openDot, test } from './fixtures/isolated-gateway.ts'

test.use({ localDesktop: true, scenario: 'dynamic' })

async function startLocalFormSite(nonce: string) {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    if (pathname === '/form') {
      res.end([
        '<!doctype html><html><head><title>Builtin Browser Form</title></head>',
        '<body style="margin:0;background:rgb(26,174,117)">',
        '<input id="note" style="position:fixed;left:40px;top:40px;width:280px;height:44px" />',
        '<select id="choice" style="position:fixed;left:40px;top:120px;width:240px;height:44px">',
        '<option value="a">Alpha</option><option value="b">Beta</option>',
        '</select>',
        `<div id="nonce" style="position:fixed;left:40px;top:200px">${nonce}</div>`,
        '</body></html>',
      ].join(''))
      return
    }
    res.end('<!doctype html><html><head><title>Home</title></head><body>ok</body></html>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('测试站点端口不可用')
  return {
    origin: `http://127.0.0.1:${address.port}`,
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function openBuiltinBrowser(page: Page, mobile: boolean) {
  if (!mobile) {
    const headerBtn = page.getByRole('button', { name: '内置浏览器', exact: true })
    await expect(headerBtn).toBeVisible()
    await headerBtn.click()
    return
  }
  await expect(page.getByRole('button', { name: '内置浏览器', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: /^Hachimi，设置与管理/u }).click()
  const settings = page.getByRole('dialog', { name: '通用', exact: true })
  await expect(settings.getByText('内置浏览器', { exact: true })).toBeVisible()
  await settings.getByRole('button', { name: '打开内置浏览器', exact: true }).click()
}

async function clickLogicalPoint(canvas: Locator, lx: number, ly: number) {
  const box = await canvas.boundingBox()
  if (!box) throw new Error('Canvas boundingBox unavailable')
  const targetRatio = 1280 / 800
  const rectRatio = box.width / box.height
  let renderWidth = box.width
  let renderHeight = box.height
  let offsetX = 0
  let offsetY = 0
  if (rectRatio > targetRatio) {
    renderWidth = box.height * targetRatio
    offsetX = (box.width - renderWidth) / 2
  } else if (rectRatio < targetRatio) {
    renderHeight = box.width / targetRatio
    offsetY = (box.height - renderHeight) / 2
  }
  const x = offsetX + (lx / 1280) * renderWidth
  const y = offsetY + (ly / 800) * renderHeight
  await canvas.click({ position: { x, y } })
}

test('本机内置浏览器 UI 端到端：双视口入口、只读切窗、显式接管操作、中文 IME 组合输入与 Select 叠加菜单', async ({ page, gateway }, info) => {
  test.slow()
  const mobile = Boolean(info.project.use.isMobile)
  const nonce = randomBytes(6).toString('hex')
  const dynamicChinese = `你好内置浏览器_${nonce}`
  const site = await startLocalFormSite(nonce)

  try {
    await gateway.writeScenario({
      steps: [],
      variants: [
        {
          startsWith: '打开本机测试页',
          channel: 'worker',
          steps: [
            {
              type: 'mcp_call',
              server: 'hachimi_desktop',
              name: 'browser_navigate',
              arguments: { url: `${site.origin}/form` },
              expectPrefix: `Page URL: ${site.origin}/form`,
            },
            { type: 'gate', name: 'ui-human-takeover' },
            {
              type: 'mcp_call',
              server: 'hachimi_desktop',
              name: 'browser_evaluate',
              arguments: {
                function: '() => ({ note: document.getElementById("note").value, choice: document.getElementById("choice").value })',
              },
              expectPrefix: '### Result\n',
            },
          ],
        },
      ],
    })

    const inputResults: Array<{ seq: number; ok: boolean; data?: unknown; error?: string }> = []
    page.on('websocket', (socket) => {
      if (new URL(socket.url()).pathname !== '/ws/browser') return
      socket.on('framereceived', ({ payload }) => {
        if (typeof payload !== 'string') return
        try {
          const msg = JSON.parse(payload) as Record<string, unknown>
          if (msg.type === 'input_result' && typeof msg.seq === 'number') {
            inputResults.push(msg as { seq: number; ok: boolean; data?: unknown; error?: string })
          }
        } catch {
          // Ignore malformed WS frame.
        }
      })
    })

    await openDot(page, gateway)

    // 1. 校验入口文案为「内置浏览器」并打开抽屉
    await openBuiltinBrowser(page, mobile)
    const pane = page.getByRole('dialog', { name: '内置浏览器' })
    await expect(pane).toBeVisible()
    await expect(pane.getByRole('button', { name: '只读查看' })).toHaveAttribute('aria-pressed', 'true')

    if (mobile) {
      await pane.getByRole('button', { name: '关闭' }).click()
      await expect(pane).toHaveCount(0)
    }

    // 2. 发送消息触发 fake-agy 浏览器任务并等待 ui-human-takeover gate
    await page.getByRole('textbox', { name: '任务' }).fill(`打开本机测试页 ${nonce}`)
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await gateway.waitForGate('ui-human-takeover', 30_000)

    if (mobile) {
      await openBuiltinBrowser(page, true)
      await expect(pane).toBeVisible()
    }

    // 3 & 4. 在「只读查看」态切换窗口胶囊，断言「只读查看」始终保持 aria-pressed="true"
    const windows = pane.getByRole('group', { name: '浏览器窗口' })
    await expect(windows.getByRole('button')).toHaveCount(2)
    const mainPill = windows.getByRole('button', { name: '主浏览器', exact: true })
    const workerPill = windows.getByRole('button').filter({ hasNotText: '主浏览器' }).first()
    const viewOnlyBtn = pane.getByRole('button', { name: '只读查看' })

    await workerPill.click()
    await expect(workerPill).toHaveAttribute('aria-pressed', 'true')
    await expect(viewOnlyBtn).toHaveAttribute('aria-pressed', 'true')

    await mainPill.click()
    await expect(mainPill).toHaveAttribute('aria-pressed', 'true')
    await expect(viewOnlyBtn).toHaveAttribute('aria-pressed', 'true')

    await workerPill.click()
    await expect(workerPill).toHaveAttribute('aria-pressed', 'true')
    await expect(viewOnlyBtn).toHaveAttribute('aria-pressed', 'true')

    // 校验地址栏与非空白 JPEG 像素
    await expect(pane.getByRole('textbox', { name: '网址' })).toHaveValue(`${site.origin}/form`)
    const canvas = pane.locator('canvas[aria-label="内置浏览器画面"]')
    await expect(canvas).toBeVisible()
    await expect.poll(async () => canvas.evaluate((el: HTMLCanvasElement) => {
      const ctx = el.getContext('2d')
      if (!ctx) return { ok: false, rgba: [0, 0, 0, 0] }
      const rgba = Array.from(ctx.getImageData(800, 500, 1, 1).data)
      return {
        ok: rgba[3] === 255 && (rgba[1] ?? 0) > 100 && (rgba[1] ?? 0) > (rgba[0] ?? 0) && (rgba[1] ?? 0) > (rgba[2] ?? 0),
        rgba,
      }
    }), { timeout: 15_000 }).toMatchObject({ ok: true })

    // 5. 只读态点击画布不触发接管，点击「接管操作」按钮显式进入接管态
    const takeoverBtn = pane.getByRole('button', { name: '接管操作' })
    await canvas.click()
    await expect(viewOnlyBtn).toHaveAttribute('aria-pressed', 'true')
    await expect(takeoverBtn).toHaveAttribute('aria-pressed', 'false')
    await expect(canvas).not.toHaveAttribute('data-screencast-takeover', 'true')
    const preTakeoverViews = desktopViewsResponseSchema.parse(await (await gateway.request('desktop/views')).json())
    expect(preTakeoverViews.state).toBe('none')

    await takeoverBtn.click()
    await expect(takeoverBtn).toHaveAttribute('aria-pressed', 'true')
    await expect(canvas).toHaveAttribute('data-screencast-takeover', 'true')
    await expect(pane.getByText('正在连接内置浏览器…')).toHaveCount(0)
    await expect(pane.getByRole('textbox', { name: '网址' })).toHaveValue(`${site.origin}/form`)
    await expect.poll(async () => {
      const views = desktopViewsResponseSchema.parse(await (await gateway.request('desktop/views')).json())
      return views.state
    }, { timeout: 15_000 }).toBe('connected')

    // 6. 点击 #note 区域 -> 中文 IME 组合输入 -> 点击 #choice 区域 -> 点选 Beta
    const beforeNoteClick = inputResults.length
    await clickLogicalPoint(canvas, 180, 62)
    const hiddenTextarea = pane.getByRole('textbox', { name: '内置浏览器键盘' })
    await expect(hiddenTextarea).toBeFocused()
    await expect.poll(() => inputResults.length).toBeGreaterThanOrEqual(beforeNoteClick + 2)

    const beforeIme = inputResults.length
    await hiddenTextarea.evaluate((el: HTMLTextAreaElement, text: string) => {
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
      el.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: 'nihao' }))
      el.value = text
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: text }))
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromComposition', data: text }))
    }, dynamicChinese)
    await expect.poll(() => inputResults.slice(beforeIme).filter((r) => r.ok).length).toBeGreaterThanOrEqual(3)

    const beforeSelect = inputResults.length
    await clickLogicalPoint(canvas, 160, 142)
    const selectList = pane.getByRole('listbox', { name: '下拉选项' })
    await expect(selectList).toBeVisible()
    await selectList.getByRole('option', { name: 'Beta' }).click()
    await expect(selectList).toHaveCount(0)
    await expect.poll(() => inputResults.slice(beforeSelect).some((r) => {
      const data = r.data as Record<string, unknown> | undefined
      return r.ok && data?.updated === true
    })).toBe(true)

    // 7. 校验工具栏不提供「原生窗口」/「切回内置」弹窗逃生口按钮
    await expect(pane.getByRole('button', { name: '原生窗口', exact: true })).toHaveCount(0)
    await expect(pane.getByRole('button', { name: '切回内置', exact: true })).toHaveCount(0)

    // 8. 点击「交还控制」-> 放行 ui-human-takeover gate -> 断言聊天主界面最终助手回复含动态中文与 b
    await pane.getByRole('button', { name: '交还控制' }).click()
    await expect(viewOnlyBtn).toHaveAttribute('aria-pressed', 'true')
    if (mobile) {
      await pane.getByRole('button', { name: '关闭' }).click()
      await expect(pane).toHaveCount(0)
    }

    await gateway.release('ui-human-takeover')
    const messages = page.getByRole('list', { name: '消息' })
    await expect(messages.getByText(dynamicChinese, { exact: false })).toBeVisible({ timeout: 15_000 })
    await expect(messages.getByText('"choice":"b"', { exact: false })).toBeVisible({ timeout: 15_000 })
  } finally {
    await site.close()
  }
})
