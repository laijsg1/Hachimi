import { randomBytes } from 'node:crypto'
import { basename } from 'node:path'
import { deflateSync } from 'node:zlib'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { startProductionProxy } from '../tests/fixtures/production-proxy.ts'
import { startRealLocalGateway } from '../../../tools/hachimi-ctl/src/real-local-fixture.ts'

type RealTarget = {
  mode: 'vps' | 'local'
  appUrl: string
  pairingCode: string
  repoDir?: string
  expectedGreeting?: string
  cleanup: () => Promise<void>
}

function createLargeNoisyPng(width = 1400, height = 950): Buffer {
  const rowBytes = width * 3 + 1
  const raw = Buffer.alloc(rowBytes * height)
  for (let y = 0; y < height; y++) {
    const offset = y * rowBytes
    raw[offset] = 0
    randomBytes(width * 3).copy(raw, offset + 1)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2

  const crc32 = (data: Buffer) => {
    let crc = 0xffffffff
    for (let i = 0; i < data.length; i++) {
      crc ^= data[i]!
      for (let bit = 0; bit < 8; bit++) {
        crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
      }
    }
    return (crc ^ 0xffffffff) >>> 0
  }

  const chunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length, 0)
    out.write(type, 4, 4, 'ascii')
    data.copy(out, 8)
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
    return out
  }

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 1 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

async function mintPairingCode(apiOrigin: string, bearerToken: string, publicUrl: string): Promise<string> {
  const response = await fetch(`${apiOrigin}/api/pairing/create`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${bearerToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ url: publicUrl, role: 'owner' }),
  })
  if (!response.ok) {
    throw new Error(`创建一次性配对码失败 (${response.status}): ${await response.text()}`)
  }
  const body = await response.json() as { pairing?: string }
  if (!body.pairing?.startsWith('hachimi-pair-v1:')) {
    throw new Error('网关未返回合法的 hachimi-pair-v1 配对码')
  }
  return body.pairing
}

async function resolveTarget(runTag: string): Promise<RealTarget | undefined> {
  const vpsUrl = process.env.HACHIMI_REAL_VPS_URL?.replace(/\/+$/u, '')
  if (vpsUrl) {
    let pairingCode = process.env.HACHIMI_REAL_PAIRING?.trim()
    if (!pairingCode) {
      const token = process.env.HACHIMI_REAL_TOKEN?.trim()
      if (!token) throw new Error('VPS 真实验收需设置 HACHIMI_REAL_PAIRING 或 HACHIMI_REAL_TOKEN。')
      pairingCode = await mintPairingCode(vpsUrl, token, vpsUrl)
    }
    return {
      mode: 'vps',
      appUrl: vpsUrl,
      pairingCode,
      repoDir: process.env.HACHIMI_REAL_REPO_DIR?.trim() || undefined,
      expectedGreeting: process.env.HACHIMI_REAL_EXPECTED_GREETING?.trim() || undefined,
      cleanup: async () => {},
    }
  }

  if (process.env.HACHIMI_REAL_LOCAL === '1') {
    const gateway = await startRealLocalGateway(runTag)
    try {
      const proxy = await startProductionProxy(gateway.url)
      try {
        const pairingCode = await mintPairingCode(gateway.url, gateway.authToken, proxy.url)
        return {
          mode: 'local',
          appUrl: proxy.url,
          pairingCode,
          repoDir: gateway.repoDir,
          expectedGreeting: gateway.expectedGreeting,
          async cleanup() {
            await proxy.close()
            await gateway.stop()
          },
        }
      } catch (error) {
        await proxy.close()
        throw error
      }
    } catch (error) {
      await gateway.stop()
      throw error
    }
  }

  return undefined
}

async function openSettingsTab(page: Page, tabName: string) {
  const dialog = page.getByRole('dialog').first()
  if (!(await dialog.isVisible())) {
    await page.getByRole('button', { name: /Hachimi，设置与管理|立即配对|配对连接/u }).first().click()
  }
  await expect(dialog).toBeVisible()
  const nav = dialog.getByRole('navigation', { name: '管理分类' })
  if (await nav.isVisible()) {
    await nav.getByRole('button', { name: tabName, exact: true }).click()
  } else {
    const mobileTab = dialog.getByRole('button', { name: tabName, exact: true }).first()
    if (await mobileTab.isVisible()) await mobileTab.click()
  }
  return dialog
}

async function closeDialog(page: Page) {
  const dialog = page.getByRole('dialog').first()
  if (await dialog.isVisible()) {
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(dialog).toBeHidden()
  }
}

async function sendMessage(page: Page, text: string, container = page.locator('main').first()) {
  const input = container.getByRole('textbox', { name: '任务', exact: true }).last()
  await expect(input).toBeVisible()
  await expect(input).toBeEnabled()
  await input.fill(text)
  const send = container.getByRole('button', { name: '发送', exact: true }).last()
  await expect(send).toBeEnabled()
  await send.click()
}

test('真实双模黄金路径 E2E（配对、流式回复与记忆遗忘、真实 Git Worktree、大图压缩与灯箱、自动化与 iPhone 视口）', async ({ page }) => {
  const runTag = randomBytes(3).toString('hex')
  const target = await resolveTarget(runTag)
  test.skip(
    !target,
    '未指定真实目标：请设置 HACHIMI_REAL_VPS_URL + HACHIMI_REAL_TOKEN（VPS 远程模式），或 HACHIMI_REAL_LOCAL=1（Mac 本地模式）。',
  )
  const activeTarget = target!

  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))

  try {
    // 1. E1: Real one-time pairing & top bar connected state
    await page.goto(activeTarget.appUrl, { waitUntil: 'domcontentloaded' })
    const consentButton = page.getByRole('button', { name: /^(?:同意并继续|Agree and Continue)$/u })
    const workbenchReady = page.getByRole('button', { name: /Hachimi，设置与管理|立即配对|配对连接/u }).first()
    await consentButton.or(workbenchReady).waitFor({ state: 'visible', timeout: 15_000 })
    if (await consentButton.isVisible()) {
      await consentButton.click()
    }
    const settings = await openSettingsTab(page, '通用')
    const pairingFallback = settings.getByRole('button', { name: '使用配对码' })
    if (await pairingFallback.isVisible()) await pairingFallback.click()
    await settings.getByRole('textbox', { name: '配对码', exact: true }).fill(activeTarget.pairingCode)
    await settings.getByRole('button', { name: '确认配对', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Hachimi，设置与管理，已连接' })).toBeVisible({ timeout: 20_000 })
    await closeDialog(page)

    // 2. E2: Live Chinese streaming reply + background Memory distillation + Forget
    const primary = page.locator('main').first()
    const assistantMessages = primary.locator('li[data-reply-turn] article[data-variant="assistant"]:not([data-kind="receipt"])')
    const initialAssistantCount = await assistantMessages.count()
    const prefMarker = `三段式复盘${runTag}`
    await sendMessage(
      page,
      `记住我以后写每周复盘时固定采用${prefMarker}格式，另外请用一句话跟我打个招呼。`,
      primary,
    )
    await expect.poll(async () => assistantMessages.count(), { timeout: 90_000 }).toBeGreaterThan(initialAssistantCount)
    const firstReply = assistantMessages.last()
    await expect(firstReply).not.toContainText('plan model', { timeout: 60_000 })
    await expect.poll(
      async () => ((await firstReply.textContent()) ?? '').trim().length,
      { timeout: 60_000 },
    ).toBeGreaterThan(4)
    await expect(primary.getByRole('textbox', { name: '任务', exact: true }).last()).toBeEnabled({ timeout: 60_000 })

    // Verify background Memory distillation & Forget in Settings -> 记忆
    await expect.poll(async () => {
      const dialog = await openSettingsTab(page, '记忆')
      const items = dialog.getByRole('list', { name: '记忆条目' }).getByRole('listitem').filter({ hasText: /复盘|三段式/u })
      if ((await items.count()) > 0) return true
      await dialog.getByRole('navigation', { name: '管理分类' }).getByRole('button', { name: '通用', exact: true }).click()
      return false
    }, { timeout: 45_000, intervals: [1500, 2500, 3500] }).toBe(true)

    const memoryDialog = page.getByRole('dialog').first()
    const targetMemory = memoryDialog.getByRole('list', { name: '记忆条目' }).getByRole('listitem').filter({ hasText: /复盘|三段式/u }).first()
    await expect(targetMemory).toBeVisible()
    await targetMemory.getByRole('button', { name: '忘掉', exact: true }).click()
    await expect(targetMemory).toBeHidden({ timeout: 15_000 })
    await closeDialog(page)

    // 3. E3: Real Git repo + node execution + adjacent git worktree with ZERO approval popups
    if (activeTarget.repoDir) {
      const worktreeName = `e2e-wt-${runTag}`
      const branchName = `feat/e2e-${runTag}`
      // Step 2 forgot the first turn's messages; send a fresh non-forgotten turn before forking into a task thread.
      const beforeForkCount = await assistantMessages.count()
      await sendMessage(page, '接下来准备检查项目仓库，请用简短一句话回复收到。', primary)
      await expect.poll(async () => assistantMessages.count(), { timeout: 90_000 }).toBeGreaterThan(beforeForkCount)
      const lastAssistant = assistantMessages.last()
      await expect(lastAssistant).toBeVisible({ timeout: 90_000 })
      await expect(lastAssistant).not.toContainText('plan model', { timeout: 60_000 })
      await expect.poll(
        async () => ((await lastAssistant.textContent()) ?? '').trim().length,
        { timeout: 60_000 },
      ).toBeGreaterThan(0)
      await expect(primary.getByRole('textbox', { name: '任务', exact: true }).last()).toBeEnabled({ timeout: 60_000 })
      await lastAssistant.locator('.thread-bubble').focus()
      await lastAssistant.getByRole('button', { name: '转入子会话' }).click()
      const pane = page.locator('#task-thread-pane')
      await expect(pane).toBeVisible()
      const dirInput = pane.getByRole('textbox', { name: '项目目录', exact: true })
      await expect(dirInput).toBeVisible()
      await dirInput.fill(activeTarget.repoDir)

      await sendMessage(
        page,
        `请检查 ${activeTarget.repoDir}，运行 node -e "import('./index.mjs').then(m => console.log(m.greeting))" 告诉我输出，并在上级目录创建分支 ${branchName} 的相邻 git worktree ../${worktreeName}，完成后汇报结果。`,
        pane,
      )

      const paneReplies = pane.locator('li[data-reply-turn]')
      await expect.poll(async () => {
        const approvalVisible = await pane.getByRole('button', { name: /允许执行|允许一次|本会话同类允许|始终允许/u }).isVisible().catch(() => false)
        if (approvalVisible) throw new Error('执行常规 Git/Node 任务时出现了多余的审批弹窗')
        const count = await paneReplies.count()
        if (count === 0) return ''
        return ((await paneReplies.last().textContent()) ?? '').trim()
      }, { timeout: 120_000, intervals: [1000, 2000] }).toContain(activeTarget.expectedGreeting ?? 'hello from')

      await expect(paneReplies.last()).toContainText(worktreeName, { timeout: 60_000 })
      await expect(pane.locator('.task-pane-header')).toContainText(basename(activeTarget.repoDir))
      await pane.getByRole('button', { name: '返回主对话', exact: true }).click()
      await expect(pane).toBeHidden()
    }

    // 4. E4: >3MB PNG client-side auto-compression + upload + Lightbox + Escape
    const largePng = createLargeNoisyPng()
    expect(largePng.byteLength).toBeGreaterThan(3 * 1024 * 1024)
    const fileInput = primary.locator('input[aria-label="选择附件"]').first()
    await fileInput.setInputFiles({
      name: `large-e2e-${runTag}.png`,
      mimeType: 'image/png',
      buffer: largePng,
    })
    await expect(primary.getByRole('list', { name: '待发送附件' }).getByText(new RegExp(`large-e2e-${runTag}\\.jpg`, 'u'))).toBeVisible({ timeout: 20_000 })
    const beforeImageCount = await assistantMessages.count()
    await sendMessage(page, '请用一句话描述这张图的主要颜色或纹理。', primary)
    await expect.poll(async () => assistantMessages.count(), { timeout: 90_000 }).toBeGreaterThan(beforeImageCount)
    await expect(primary.getByRole('textbox', { name: '任务', exact: true }).last()).toBeEnabled({ timeout: 60_000 })

    const zoomButton = primary.getByRole('button', { name: new RegExp(`放大 large-e2e-${runTag}\\.jpg`, 'u') }).first()
    await expect(zoomButton).toBeVisible()
    await zoomButton.click()
    const lightbox = page.getByRole('dialog').last()
    await expect(lightbox).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(lightbox).toBeHidden()

    // 5. E6 + Mobile 390×844 responsive check
    const autoDialog = await openSettingsTab(page, '自动化')
    await expect(autoDialog).toContainText('定时提醒与自动化例程')
    await expect(autoDialog.getByRole('heading', { name: 'Heartbeat 巡检', exact: true })).toHaveCount(0)

    const appsDialog = await openSettingsTab(page, '应用')
    await expect(appsDialog.getByRole('button', { name: '连接应用', exact: true })).toBeVisible()
    await expect(appsDialog.getByRole('button', { name: '自定义 MCP', exact: true })).toBeVisible()
    await expect(appsDialog.getByRole('button', { name: '数据源感知', exact: true })).toHaveCount(0)

    const memoryFocusDialog = await openSettingsTab(page, '记忆')
    await memoryFocusDialog.getByRole('button', { name: '预期关注', exact: true }).click()
    await expect(memoryFocusDialog.getByRole('region', { name: '预期关注' })).toBeVisible()

    await openSettingsTab(page, '保险库')
    await expect(page.getByRole('dialog').first().getByText(/登录凭据|API 凭据/u).first()).toBeVisible()
    await closeDialog(page)

    // Switch to iPhone 390×844 and assert zero horizontal overflow in Settings & main view
    await page.setViewportSize({ width: 390, height: 844 })
    const mobileDialog = await openSettingsTab(page, '通用')
    const dialogBox = await mobileDialog.boundingBox()
    expect(dialogBox?.width ?? 999).toBeLessThanOrEqual(391)
    const openOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(openOverflow).toBeLessThanOrEqual(1)
    await closeDialog(page)
    const closedOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(closedOverflow).toBeLessThanOrEqual(1)

    expect(pageErrors).toEqual([])
  } finally {
    await activeTarget.cleanup()
  }
})
