import { randomBytes } from 'node:crypto'
import { readFile, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import { primaryBootstrapSchema, taskThreadSchema } from '@hachimi/protocol'
import { interceptSessionSocket } from '../tests/fixtures/interrupt-session.ts'
import { startProductionProxy } from '../tests/fixtures/production-proxy.ts'
import { startRealLocalGateway } from '../../../tools/hachimi-ctl/src/real-local-fixture.ts'

type RealTarget = {
  mode: 'vps' | 'local'
  appUrl: string
  pairingCode: string
  repoDir?: string
  cleanup: () => Promise<void>
}

const forbiddenWindowText = /Native Window|原生窗口/u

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

async function openSettingsTab(page: Page, tabName: string, navLabel = '管理分类') {
  const dialog = page.getByRole('dialog').first()
  if (!(await dialog.isVisible())) {
    await page.getByRole('button', {
      name: /Hachimi，设置与管理|Hachimi, Settings & Management|立即配对|配对连接|Pair Now|Pair/u,
    }).first().click()
  }
  await expect(dialog).toBeVisible()
  const nav = dialog.getByRole('navigation', { name: navLabel })
  if (await nav.isVisible()) {
    await nav.getByRole('button', { name: tabName, exact: true }).click()
  } else {
    const mobileTab = dialog.getByRole('button', { name: tabName, exact: true }).first()
    if (await mobileTab.isVisible()) await mobileTab.click()
  }
  return dialog
}

async function closeDialog(page: Page, closeLabel = '关闭') {
  const dialog = page.getByRole('dialog').first()
  if (await dialog.isVisible()) {
    await dialog.getByRole('button', { name: closeLabel, exact: true }).click()
    await expect(dialog).toBeHidden()
  }
}

async function sendMessage(container: Locator, text: string) {
  const input = container.getByRole('textbox', { name: '任务', exact: true }).last()
  await expect(input).toBeVisible()
  await expect(input).toBeEnabled()
  await input.fill(text)
  const sendButton = container.getByRole('button', { name: '发送', exact: true }).last()
  await expect(sendButton).toBeEnabled()
  await sendButton.click()
}

test.describe.configure({ timeout: 720_000 })

test('真实验收冒烟（跨标签配对同步、子会话模型/思考/停止/压缩闭环、中英往返与 OAuth、保险库 CRUD 与 390×844 草稿保留）', async ({ page, context }) => {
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
    // 1. Consent Gate + Real Pairing + Cross-Tab Same-Origin Pairing Sync
    await page.goto(activeTarget.appUrl, { waitUntil: 'domcontentloaded' })
    const consentA = page.getByRole('button', { name: '同意并继续', exact: true })
    await expect(consentA).toBeVisible({ timeout: 15_000 })

    const tabB = await context.newPage()
    tabB.on('pageerror', (error) => pageErrors.push(error.message))
    await tabB.goto(activeTarget.appUrl, { waitUntil: 'domcontentloaded' })
    const consentB = tabB.getByRole('button', { name: '同意并继续', exact: true })
    await expect(consentB).toBeVisible({ timeout: 15_000 })

    await consentB.click()
    await expect(consentB).toBeHidden()
    // Tab A leaves consent gate automatically via storage sync without reload
    await expect(consentA).toBeHidden({ timeout: 15_000 })
    await expect(page.getByRole('button', { name: /立即配对|Hachimi，设置与管理/u }).first()).toBeVisible({ timeout: 15_000 })

    const settingsB = await openSettingsTab(tabB, '通用')
    const pairingFallback = settingsB.getByRole('button', { name: '使用配对码' })
    if (await pairingFallback.isVisible()) await pairingFallback.click()
    await settingsB.getByRole('textbox', { name: '配对码', exact: true }).fill(activeTarget.pairingCode)
    await settingsB.getByRole('button', { name: '确认配对', exact: true }).click()
    await expect(tabB.getByRole('button', { name: 'Hachimi，设置与管理，已连接' })).toBeVisible({ timeout: 20_000 })

    // Tab A auto-connects without reload via same-origin pairing sync
    await expect(page.getByRole('button', { name: 'Hachimi，设置与管理，已连接' })).toBeVisible({ timeout: 20_000 })

    // 2. Subsession Full Lifecycle with Real agy
    const primary = page.locator('main').first()
    const primaryReplies = primary.locator('li[data-reply-turn] article[data-variant="assistant"]:not([data-kind="receipt"])')
    const initialPrimaryCount = await primaryReplies.count()
    await sendMessage(primary, '请只回复"主会话已就绪"。')
    await expect.poll(async () => primaryReplies.count(), { timeout: 90_000 }).toBeGreaterThan(initialPrimaryCount)
    await expect(primary.getByRole('textbox', { name: '任务', exact: true }).last()).toBeEnabled({ timeout: 60_000 })

    // Fork into subsession
    const lastPrimaryReply = primaryReplies.last()
    await lastPrimaryReply.locator('.thread-bubble').focus()
    await lastPrimaryReply.getByRole('button', { name: '转入子会话' }).click()
    const pane = page.locator('#task-thread-pane')
    await expect(pane).toBeVisible()
    if (activeTarget.repoDir) {
      const dirInput = pane.getByRole('textbox', { name: '项目目录', exact: true })
      await expect(dirInput).toBeVisible()
      await dirInput.fill(activeTarget.repoDir)
    }

    const paneReplies = pane.locator('li[data-reply-turn] article[data-variant="assistant"]:not([data-kind="receipt"]):not([data-step="true"])')
    const createResponsePromise = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/task-threads' && response.request().method() === 'POST')
    await sendMessage(pane, '请只回复"子会话已启动"。')
    const createResponse = await createResponsePromise
    expect(createResponse.status()).toBe(200)
    await expect.poll(async () => paneReplies.count(), { timeout: 90_000 }).toBeGreaterThan(0)
    await expect(pane.getByRole('textbox', { name: '任务', exact: true }).last()).toBeEnabled({ timeout: 60_000 })

    // Switch Model and immediately select Thinking Level (Fix 2 verification)
    const modelButton = pane.getByRole('button', { name: '模型', exact: true })
    const thoughtButton = pane.getByRole('button', { name: '思考档位', exact: true })
    await expect(modelButton).toBeVisible()
    await expect(modelButton).toBeEnabled()
    await modelButton.click()
    const modelOptions = pane.getByRole('listbox', { name: '模型' }).getByRole('option')
    const modelCount = await modelOptions.count()
    expect(modelCount).toBeGreaterThan(1)
    const currentModelText = (await modelButton.locator('.config-value').textContent())?.trim() ?? ''
    let chosenModelIndex = 1
    for (let i = 1; i < modelCount; i++) {
      const candidateText = (await modelOptions.nth(i).textContent())?.trim() ?? ''
      if (candidateText && candidateText !== currentModelText) {
        chosenModelIndex = i
        break
      }
    }
    const chosenModelName = (await modelOptions.nth(chosenModelIndex).textContent())?.trim() ?? ''
    const modelPatchPromise = page.waitForResponse((response) => {
      if (!/\/api\/task-threads\/[^/]+\/config$/u.test(new URL(response.url()).pathname)) return false
      if (response.request().method() !== 'PATCH') return false
      const body = response.request().postDataJSON() as { model?: unknown } | null
      return typeof body?.model === 'string'
    })
    await modelOptions.nth(chosenModelIndex).click()

    let chosenThoughtName: string | null = null
    let thoughtPatchPromise: ReturnType<Page['waitForResponse']> | null = null
    if (await thoughtButton.isVisible()) {
      await expect(thoughtButton).toBeEnabled()
      await thoughtButton.click()
      const thoughtOptions = pane.getByRole('listbox', { name: '思考档位' }).getByRole('option')
      const thoughtCount = await thoughtOptions.count()
      if (thoughtCount > 0) {
        const currentThoughtText = (await thoughtButton.locator('.config-value').textContent())?.trim() ?? ''
        let chosenThoughtIndex = thoughtCount - 1
        for (let i = 0; i < thoughtCount; i++) {
          const candidateText = (await thoughtOptions.nth(i).textContent())?.trim() ?? ''
          if (candidateText && candidateText !== currentThoughtText) {
            chosenThoughtIndex = i
            break
          }
        }
        chosenThoughtName = (await thoughtOptions.nth(chosenThoughtIndex).textContent())?.trim() ?? ''
        thoughtPatchPromise = page.waitForResponse((response) => {
          if (!/\/api\/task-threads\/[^/]+\/config$/u.test(new URL(response.url()).pathname)) return false
          if (response.request().method() !== 'PATCH') return false
          const body = response.request().postDataJSON() as { thoughtLevel?: unknown } | null
          return typeof body?.thoughtLevel === 'string'
        })
        await thoughtOptions.nth(chosenThoughtIndex).click()
      }
    }

    expect((await modelPatchPromise).status()).toBe(200)
    if (thoughtPatchPromise) {
      expect((await thoughtPatchPromise).status()).toBe(200)
    }
    await expect(modelButton).toContainText(chosenModelName)
    if (chosenThoughtName) {
      await expect(thoughtButton).toContainText(chosenThoughtName)
    }

    // Reload and verify persisted subsession config
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('button', { name: 'Hachimi，设置与管理，已连接' })).toBeVisible({ timeout: 20_000 })
    const latestAnchor = primary.locator('.thread-anchor-button').last()
    await expect(latestAnchor).toBeVisible({ timeout: 20_000 })
    await latestAnchor.click()
    await expect(pane).toBeVisible()
    await expect(pane.getByRole('button', { name: '模型', exact: true })).toContainText(chosenModelName)
    if (chosenThoughtName) {
      await expect(pane.getByRole('button', { name: '思考档位', exact: true })).toContainText(chosenThoughtName)
    }

    // Start a real terminal command turn and click 停止 -> 已停止 -> clean follow-up
    await expect(paneReplies.first()).toBeVisible({ timeout: 20_000 })
    const beforeStopReplies = await paneReplies.count()
    await sendMessage(pane, '请立即在终端运行命令 sleep 15 && echo SMOKE_SHOULD_NOT_FINISH，等待命令完成后再汇报。')
    await expect(pane.locator('.task-pane-toolbar .thread-anchor-status')).toHaveText('运行中', { timeout: 30_000 })
    const stopButton = pane.getByRole('button', { name: '停止', exact: true })
    await expect(stopButton).toBeVisible({ timeout: 30_000 })
    await expect(stopButton).toBeEnabled()
    await stopButton.click()

    const paneInput = pane.getByRole('textbox', { name: '任务', exact: true }).last()
    await expect(paneInput).toBeEnabled({ timeout: 45_000 })
    await expect(pane.locator('.task-pane-toolbar .thread-anchor-status')).toHaveText('已停止', { timeout: 15_000 })
    await expect(paneReplies).toHaveCount(beforeStopReplies)

    await sendMessage(pane, '请只回复"停止后恢复正常"。')
    await expect.poll(async () => paneReplies.count(), { timeout: 90_000 }).toBeGreaterThan(beforeStopReplies)
    await expect(paneReplies.last()).toContainText('停止后恢复正常', { timeout: 60_000 })
    await expect(paneReplies.last()).not.toContainText('SMOKE_SHOULD_NOT_FINISH')
    await expect(paneInput).toBeEnabled({ timeout: 60_000 })

    // Real research subagent + interrupt-and-append verification without false uncertain receipt
    const beforeResearchReplies = await paneReplies.count()
    await sendMessage(pane, '请使用 invoke_subagent（TypeName: "research", Model: "flash"）只读查看当前目录的文件列表后，用一句话总结，不要修改任何文件。')
    await expect(pane.locator('.task-pane-toolbar .thread-anchor-status')).toHaveText('运行中', { timeout: 30_000 })
    const appendResponsePromise = page.waitForResponse((response) =>
      /\/api\/task-threads\/[^/]+\/messages$/u.test(new URL(response.url()).pathname)
      && response.request().method() === 'POST')
    await sendMessage(pane, '补充要求：回答结尾请附上字面量 "RESEARCH_APPEND_OK"。')
    const appendResponse = await appendResponsePromise
    expect(appendResponse.status()).toBe(200)
    expect(appendResponse.request().postDataJSON()).toMatchObject({ interrupt: true })
    await expect.poll(async () => paneReplies.count(), { timeout: 120_000 }).toBeGreaterThan(beforeResearchReplies)
    await expect(paneReplies.last()).toContainText('RESEARCH_APPEND_OK', { timeout: 60_000 })
    await expect(pane.getByText(/操作结果待核对/u)).toHaveCount(0)
    await expect(paneInput).toBeEnabled({ timeout: 60_000 })

    // Subsession "Items" Tab & record_thread_item + structured Quote & Steer verification
    const itemsTab = pane.getByRole('tab', { name: /^事项/u })
    await expect(itemsTab).toBeVisible()
    const itemTag = 'SMOKE_DECISION_' + runTag
    const beforeItemReplies = await paneReplies.count()
    await sendMessage(
      pane,
      `请调用 record_thread_item 记录一条 decision 事项（title 包含 "${itemTag}"，detail 简述选了方案 A 放弃方案 B），完成后只回复 "ITEM_RECORDED_${runTag}"。`,
    )
    await expect.poll(async () => paneReplies.count(), { timeout: 90_000 }).toBeGreaterThan(beforeItemReplies)
    await expect(paneReplies.last()).toContainText('ITEM_RECORDED_' + runTag, { timeout: 60_000 })
    await itemsTab.click()
    const decisionCard = pane.locator('.task-item-card[data-item-kind="decision"]').filter({ hasText: itemTag })
    await expect(decisionCard).toBeVisible({ timeout: 20_000 })
    await decisionCard.getByRole('button', { name: /引用事项/u }).click()
    await expect(pane.locator('.composer-item-quote')).toContainText(itemTag)
    await pane.locator('.composer-item-quote button').click()
    await pane.getByRole('tab', { name: /^聊天/u }).click()

    const reportCode = '周报-' + runTag
    const original = '交付批次-A-' + runTag
    const replacement = '交付批次-B-' + runTag
    await closeDialog(tabB)
    const otherPrimary = tabB.locator('main').first()
    const routerReplies = otherPrimary.locator('li[data-reply-turn] article[data-variant="assistant"]:not([data-kind="receipt"]):not([data-step="true"])')
    await sendMessage(otherPrimary, '请用 memory 工具把我的周报标题偏好「' + reportCode + '」记入 user。完成后回复“标题已记录”。')
    await expect(routerReplies.last()).toContainText('标题已记录', { timeout: 90_000 })
    await tabB.setViewportSize({ width: 390, height: 844 })
    const memory = await openSettingsTab(tabB, '记忆')
    await memory.getByRole('button', { name: '偏好与风格', exact: true }).click()
    const preference = memory.getByRole('listitem').filter({ hasText: reportCode })
    await expect(preference).toContainText('对话记录')
    await sendMessage(pane, '请用 memory 工具将项目交付批次「' + original + '」记入长期笔记。完成后只回复“批次已记录”。')
    await expect(paneReplies.last()).toContainText('批次已记录', { timeout: 90_000 })
    await memory.getByRole('button', { name: '长期笔记', exact: true }).click()
    await expect(memory.getByRole('listitem').filter({ hasText: original })).toContainText('对话记录')
    await sendMessage(pane, '项目交付批次更新为「' + replacement + '」。请用 memory 的 replace 替换原笔记。只回复“批次已更新”。')
    await expect(paneReplies.last()).toContainText('批次已更新', { timeout: 90_000 })
    const head = memory.getByRole('listitem').filter({ hasText: replacement })
    await expect(head).toBeVisible()
    expect(await memory.locator('.drawer-content').evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
    await expect(memory.getByRole('listitem').filter({ hasText: original })).toHaveCount(0)
    await closeDialog(tabB)
    await sendMessage(otherPrimary, '根据已保存的长期笔记，当前项目的交付批次是什么？只回复完整代号。')
    await expect(routerReplies.last()).toContainText(replacement, { timeout: 90_000 })

    // The first post-compact turn must see the fact from the other conversation.
    await paneInput.click()
    await paneInput.fill('/')
    const compactOption = pane.getByRole('button', { name: /整理并压缩上下文/u })
    await expect(compactOption).toBeVisible()
    await expect(compactOption).toBeEnabled()
    await paneInput.press('Enter')
    await expect(paneInput).toHaveValue('/compact ')
    await expect(compactOption).toHaveCount(0)

    const compactResponsePromise = page.waitForResponse((response) =>
      /\/api\/task-threads\/[^/]+\/compact$/u.test(new URL(response.url()).pathname)
      && response.request().method() === 'POST')
    await paneInput.press('Enter')
    expect((await compactResponsePromise).status()).toBe(200)
    await expect(pane.getByText(/已完成上下文压缩/u).last()).toBeVisible({ timeout: 90_000 })
    await expect(paneInput).toBeEnabled({ timeout: 60_000 })

    const beforePostCompactCount = await paneReplies.count()
    await sendMessage(pane, '根据已记住的长期偏好，我的周报标题固定使用什么代号？只回复完整代号。')
    await expect.poll(async () => paneReplies.count(), { timeout: 90_000 }).toBeGreaterThan(beforePostCompactCount)
    await expect(paneReplies.last()).toContainText(reportCode, { timeout: 60_000 })
    await expect(paneInput).toBeEnabled({ timeout: 60_000 })

    await openSettingsTab(tabB, '记忆')
    await expect(memory.getByRole('progressbar')).toHaveCount(2)
    await memory.getByRole('button', { name: '长期笔记', exact: true }).click()
    await head.getByRole('button', { name: '忘掉' }).click()
    const [consolidated] = await Promise.all([
      tabB.waitForResponse(r => new URL(r.url()).pathname === '/api/memory/consolidate' && r.request().method() === 'POST', { timeout: 300_000 }),
      memory.getByRole('button', { name: '立即整理' }).click(),
    ])
    expect(consolidated.ok()).toBe(true)
    expect((await consolidated.json()).result.dream).toEqual(expect.any(Number))
    await expect(memory.getByText(/^上次整理/u)).toBeVisible()
    await expect(head).toHaveCount(0)
    await expect(memory.getByRole('listitem').filter({ hasText: original })).toHaveCount(0)
    await closeDialog(tabB)
    await sendMessage(otherPrimary, '请你直接用 memory 工具 remove 并设置 privacy=true，忘掉刚才记录的周报标题偏好。完成后只回复“标题已忘掉”。')
    await expect(routerReplies.last()).toContainText('标题已忘掉', { timeout: 90_000 })
    await openSettingsTab(tabB, '记忆')
    await memory.getByRole('button', { name: '偏好与风格', exact: true }).click()
    await expect(preference).toHaveCount(0)
    await tabB.close()

    // Hot-resume follow-up sending bare "1" and verifying context continuity across session/resume
    const beforeOptionPromptCount = await paneReplies.count()
    await sendMessage(pane, '请记住这两个选项：1. 只回复"OPTION_ONE_OK" 2. 只回复"OPTION_TWO_OK"。现在先只回复"选项已准备"，等我发送数字序号再执行。')
    await expect.poll(async () => paneReplies.count(), { timeout: 90_000 }).toBeGreaterThan(beforeOptionPromptCount)
    await expect(paneInput).toBeEnabled({ timeout: 60_000 })

    const beforeDigitOneCount = await paneReplies.count()
    const digitOnePromise = page.waitForResponse((response) =>
      /\/api\/task-threads\/[^/]+\/messages$/u.test(new URL(response.url()).pathname)
      && response.request().method() === 'POST')
    await sendMessage(pane, '1')
    const digitOneResponse = await digitOnePromise
    expect(digitOneResponse.status()).toBe(200)
    expect(digitOneResponse.request().postDataJSON()).toMatchObject({ text: '1' })
    await expect.poll(async () => paneReplies.count(), { timeout: 90_000 }).toBeGreaterThan(beforeDigitOneCount)
    await expect(paneReplies.last()).toContainText('OPTION_ONE_OK', { timeout: 60_000 })
    await expect(paneInput).toBeEnabled({ timeout: 60_000 })

    await pane.getByRole('button', { name: '返回主对话', exact: true }).click()
    await expect(pane).toBeHidden()

    // 3. Full-Site zh-CN <-> English Round-Trip + Bilingual /mcp-oauth/callback
    const zhDialog = await openSettingsTab(page, '通用')
    await zhDialog.getByRole('combobox', { name: '语言', exact: true }).selectOption('en')
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await expect(zhDialog).toHaveAccessibleName('General')
    const enNav = zhDialog.getByRole('navigation', { name: 'Settings categories' })
    await expect(enNav.getByRole('button')).toHaveText(['General', 'Account', 'Automation', 'Apps', 'Vault', 'Memory', 'About'])
    const workspaceSection = zhDialog.locator('section[aria-labelledby="settings-desktop"]')
    if (await workspaceSection.isVisible()) {
      await expect(workspaceSection).toContainText(/Built-in Browser|Cloud Desktop/u)
    }
    expect(await page.locator('body').innerText()).not.toMatch(forbiddenWindowText)

    // Reload and verify English persists
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('button', { name: 'Hachimi, Settings & Management, Connected' })).toBeVisible({ timeout: 20_000 })
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')

    const enDialog = await openSettingsTab(page, 'General', 'Settings categories')
    await enDialog.getByRole('combobox', { name: 'Language', exact: true }).selectOption('zh-CN')
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
    await expect(enDialog).toHaveAccessibleName('通用')
    await closeDialog(page)

    const zhOauth = await page.request.get(`${activeTarget.appUrl}/mcp-oauth/callback?state=invalid-smoke&code=test`, {
      headers: { 'accept-language': 'zh-CN' },
    })
    expect(zhOauth.status()).toBe(400)
    expect(zhOauth.headers()['cache-control']).toBe('no-store')
    expect(zhOauth.headers()['referrer-policy']).toBe('no-referrer')
    expect(await zhOauth.text()).toContain('应用授权无效或已过期')

    const enOauth = await page.request.get(`${activeTarget.appUrl}/mcp-oauth/callback?state=invalid-smoke&code=test`, {
      headers: { 'accept-language': 'en-US,en;q=0.9' },
    })
    expect(enOauth.status()).toBe(400)
    expect(enOauth.headers()['cache-control']).toBe('no-store')
    expect(enOauth.headers()['referrer-policy']).toBe('no-referrer')
    expect(await enOauth.text()).toContain('App Authorization Invalid or Expired')

    // 4. Vault API Credential CRUD + Mobile 390x844 Draft Preservation & Zero Overflow
    const vaultDialog = await openSettingsTab(page, '保险库')
    const apiTabButton = vaultDialog.getByRole('button', { name: 'API 凭据与操作模板', exact: true })
    await apiTabButton.or(vaultDialog.locator('.vault-status')).waitFor({ state: 'visible', timeout: 15_000 })
    if (await apiTabButton.isVisible()) {
      const credLabel = `Smoke-${runTag}`
      const secretV1 = `smoke-secret-v1-${runTag}`
      const secretV2 = `smoke-secret-v2-${runTag}`
      await apiTabButton.click()
      const apiRegion = vaultDialog.getByRole('region', { name: 'API 凭据', exact: true })
      await apiRegion.getByLabel('凭据标签').fill(credLabel)
      await apiRegion.getByLabel('API 密钥', { exact: true }).fill(secretV1)
      await apiRegion.getByRole('button', { name: '保存 API 凭据', exact: true }).click()

      const card = apiRegion.getByRole('region', { name: credLabel })
      await expect(card.getByText(/凭据 v1 ·/u)).toBeVisible({ timeout: 15_000 })
      expect(await vaultDialog.textContent()).not.toContain(secretV1)

      await card.getByRole('button', { name: '编辑 / 轮换', exact: true }).click()
      await card.getByLabel('新 API 密钥（可选）').fill(secretV2)
      await card.getByRole('button', { name: '保存凭据变更', exact: true }).click()
      await expect(card.getByText(/凭据 v2 ·/u)).toBeVisible({ timeout: 15_000 })
      expect(await vaultDialog.textContent()).not.toContain(secretV2)

      await card.getByRole('button', { name: '删除凭据', exact: true }).click()
      await card.getByRole('button', { name: '确认删除凭据', exact: true }).click()
      await expect(card).toHaveCount(0)

      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(page.getByRole('button', { name: 'Hachimi，设置与管理，已连接' })).toBeVisible({ timeout: 20_000 })
      const reloadedVault = await openSettingsTab(page, '保险库')
      await reloadedVault.getByRole('button', { name: 'API 凭据与操作模板', exact: true }).click()
      await expect(reloadedVault.getByRole('region', { name: 'API 凭据', exact: true }).getByRole('region', { name: credLabel })).toHaveCount(0)
    }
    await closeDialog(page)

    // Mobile 390x844 draft preservation & zero horizontal overflow
    const primaryInput = primary.getByRole('textbox', { name: '任务', exact: true }).last()
    const mobileDraft = `移动草稿-${runTag}`
    await primaryInput.fill(mobileDraft)
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(primaryInput).toHaveValue(mobileDraft)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1)

    const mobileDialog = await openSettingsTab(page, '通用')
    const dialogBox = await mobileDialog.boundingBox()
    expect(dialogBox?.width ?? 999).toBeLessThanOrEqual(391)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1)
    await closeDialog(page)

    await expect(primaryInput).toHaveValue(mobileDraft)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1)
    expect(pageErrors).toEqual([])
  } finally {
    await activeTarget.cleanup()
  }
})

async function pairPrimary(page: Page, activeTarget: RealTarget) {
  await page.goto(activeTarget.appUrl, { waitUntil: 'domcontentloaded' })
  const consent = page.getByRole('button', { name: '同意并继续', exact: true })
  await expect(consent).toBeVisible({ timeout: 15_000 })
  await consent.click()
  await expect(consent).toBeHidden()

  const settings = await openSettingsTab(page, '通用')
  const pairingFallback = settings.getByRole('button', { name: '使用配对码' })
  if (await pairingFallback.isVisible()) await pairingFallback.click()
  await settings.getByRole('textbox', { name: '配对码', exact: true }).fill(activeTarget.pairingCode)
  await settings.getByRole('button', { name: '确认配对', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Hachimi，设置与管理，已连接' })).toBeVisible({ timeout: 20_000 })
  await closeDialog(page)

  const primary = page.locator('main').first()
  const primaryReplies = primary.locator('li[data-reply-turn] article[data-variant="assistant"]:not([data-kind="receipt"])')
  return { primary, primaryReplies }
}

async function pairAndFork(page: Page, activeTarget: RealTarget) {
  const { primary, primaryReplies } = await pairPrimary(page, activeTarget)
  const initialPrimaryCount = await primaryReplies.count()
  await sendMessage(primary, '请只回复"主会话在线"。')
  await expect.poll(async () => primaryReplies.count(), { timeout: 90_000 }).toBeGreaterThan(initialPrimaryCount)
  await expect(primary.getByRole('textbox', { name: '任务', exact: true }).last()).toBeEnabled({ timeout: 60_000 })

  const pane = await forkFromReply(page, activeTarget, primaryReplies.last())
  return { primary, primaryReplies, pane }
}

async function forkFromReply(page: Page, activeTarget: RealTarget, lastPrimaryReply: Locator) {
  await lastPrimaryReply.locator('.thread-bubble').focus()
  await lastPrimaryReply.getByRole('button', { name: '转入子会话' }).click()
  const pane = page.locator('#task-thread-pane')
  await expect(pane).toBeVisible()
  if (activeTarget.repoDir) {
    const dirInput = pane.getByRole('textbox', { name: '项目目录', exact: true })
    await expect(dirInput).toBeVisible()
    await dirInput.fill(activeTarget.repoDir)
  }
  return pane
}

test('前台子会话在短暂断线时完成，重连后只在子会话显示结果', async ({ page }) => {
  page.setDefaultTimeout(20_000)
  const tag = randomBytes(5).toString('hex')
  const target = await resolveTarget(`presence-${tag}`)
  test.skip(!target, '需要隔离真实网关')
  if (!target) return
  try {
    const interrupt = await interceptSessionSocket(page)
    const { pane } = await pairAndFork(page, target)
    const created = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/task-threads' && response.request().method() === 'POST')
    await sendMessage(pane, `不要调用工具。只回复「已收到 ${tag}」，等我确认。`)
    const response = await created
    expect(response.status()).toBe(200)
    const { sessionId } = taskThreadSchema.parse((await response.json()).taskThread)
    const authorization = await response.request().headerValue('authorization')
    if (!authorization) throw new Error('缺少已配对设备凭据')
    const read = async (path: string) => {
      const result = await fetch(`${target.appUrl}/api/${path}?taskThreadsV7=1`, { headers: { authorization } })
      if (!result.ok) throw new Error(`读取验收状态失败 (${result.status})`)
      return result.json()
    }
    const status = async () => taskThreadSchema.parse((await read(`task-threads/${sessionId}/bootstrap`)).taskThread).status
    const reconnect = await interrupt()
    await expect.poll(status, { timeout: 35_000 }).toBe('completed')
    await reconnect()
    await expect(pane.locator('article[data-variant="assistant"]')).toContainText([tag], { timeout: 20_000 })
    await page.setViewportSize({ width: 390, height: 844 })
    await pane.getByRole('button', { name: '返回主对话', exact: true }).click()
    await expect(pane).toBeHidden()
    const { tailMessages } = primaryBootstrapSchema.parse(await read('primary/bootstrap'))
    expect(tailMessages.some((m) => m.threadCheckin?.threadSessionId === sessionId)).toBe(false)
  } finally {
    await target.cleanup()
  }
})

test('子会话长尾选项汇报与主会话直复转发闭环（Resident Router 统一唤醒 + reply_task_thread）', async ({ page }) => {
  const runTag = randomBytes(3).toString('hex')
  const target = await resolveTarget(`subsession-${runTag}`)
  test.skip(
    !target,
    '未指定真实目标：请设置 HACHIMI_REAL_VPS_URL + HACHIMI_REAL_TOKEN（VPS 远程模式），或 HACHIMI_REAL_LOCAL=1（Mac 本地模式）。',
  )
  const activeTarget = target!

  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))

  try {
    const { primary, primaryReplies, pane } = await pairAndFork(page, activeTarget)
    const createResponsePromise = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/task-threads' && response.request().method() === 'POST')
    await sendMessage(
      pane,
      '不要调用任何文件或终端工具。请先用中文写约 700 字的数据库对比分析，然后在回答最末尾明确列出「接下来怎么处理？」的两个互斥选项（选项 1：采用 PostgreSQL；选项 2：采用 SQLite），并明确询问用户选择哪一个。',
    )
    expect((await createResponsePromise).status()).toBe(200)

    // Leave the subsession immediately so the user stays in primary chat when the subsession completes
    await pane.getByRole('button', { name: '返回主对话', exact: true }).click()
    await expect(pane).toBeHidden()

    // Resident Router must emit a normal assistant Markdown briefing with clickable source link (no legacy checkin card)
    const briefingBubble = primary.locator('article.thread-message[data-variant="assistant"]').filter({
      has: page.locator('button.thread-checkin-source'),
    }).last()
    await expect(briefingBubble).toBeVisible({ timeout: 150_000 })
    await expect(primary.locator('.thread-checkin-card')).toHaveCount(0)
    await expect(briefingBubble).toContainText(/SQLite|PostgreSQL/u)

    // Reply directly in primary chat -> Router forwards via reply_task_thread and confirms in primary timeline
    const beforeForwardPrimaryCount = await primaryReplies.count()
    await sendMessage(primary, '刚才汇报的数据库选型子任务我选选项 2（SQLite），请直接转告那个子会话按选项 2（SQLite）继续确认。')
    await expect.poll(async () => primaryReplies.count(), { timeout: 90_000 }).toBeGreaterThan(beforeForwardPrimaryCount)
    await expect(primaryReplies.last()).toContainText(/SQLite|选项\s*2|转告|已/u, { timeout: 30_000 })

    // Click the source link on the briefing bubble -> verify forwarded decision and Worker completion inside subsession
    await briefingBubble.locator('button.thread-checkin-source').click()
    await expect(pane).toBeVisible()
    const paneReplies = pane.locator('li[data-reply-turn] article[data-variant="assistant"]:not([data-kind="receipt"]):not([data-step="true"])')
    await expect.poll(async () => paneReplies.count(), { timeout: 120_000 }).toBeGreaterThanOrEqual(2)
    await expect(paneReplies.last()).toContainText(/SQLite|选项\s*2/u, { timeout: 60_000 })
    expect(pageErrors).toEqual([])
  } finally {
    await activeTarget.cleanup()
  }
})

test('真实验收冒烟：Rich Reply（真实 Worker 密封 SVG、沙箱交互组件与 show_card 闭环）', async ({ page }) => {
  const runTag = randomBytes(3).toString('hex')
  const target = await resolveTarget(`rich-reply-${runTag}`)
  test.skip(
    !target,
    '未指定真实目标：请设置 HACHIMI_REAL_VPS_URL + HACHIMI_REAL_TOKEN（VPS 远程模式），或 HACHIMI_REAL_LOCAL=1（Mac 本地模式）。',
  )
  const activeTarget = target!

  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))

  const attachmentResponses = new Map<string, {
    status: number
    contentType: string
    nosniff: string | null
    csp: string | null
    disposition: string | null
  }>()
  page.on('response', (response) => {
    try {
      const pathname = new URL(response.url()).pathname
      const match = /^\/api\/attachments\/([^/]+)$/u.exec(pathname)
      if (!match?.[1]) return
      const headers = response.headers()
      attachmentResponses.set(match[1], {
        status: response.status(),
        contentType: headers['content-type'] ?? '',
        nosniff: headers['x-content-type-options'] ?? null,
        csp: headers['content-security-policy'] ?? null,
        disposition: headers['content-disposition'] ?? null,
      })
    } catch {
      // Ignore non-HTTP URLs (blob:, data:, etc.)
    }
  })

  try {
    await page.goto(activeTarget.appUrl, { waitUntil: 'domcontentloaded' })
    const consent = page.getByRole('button', { name: '同意并继续', exact: true })
    await expect(consent).toBeVisible({ timeout: 15_000 })
    await consent.click()
    await expect(consent).toBeHidden()

    const settings = await openSettingsTab(page, '通用')
    const pairingFallback = settings.getByRole('button', { name: '使用配对码' })
    if (await pairingFallback.isVisible()) await pairingFallback.click()
    await settings.getByRole('textbox', { name: '配对码', exact: true }).fill(activeTarget.pairingCode)
    await settings.getByRole('button', { name: '确认配对', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Hachimi，设置与管理，已连接' })).toBeVisible({ timeout: 20_000 })
    await closeDialog(page)

    const primary = page.locator('main').first()
    const richPrompt = [
      `[RichReplySmoke-${runTag}] 请直接在本轮独立报告目录 reports/<scope>/ 下生成两个最小自包含文件，并在同一条最终回复中展示：`,
      '1. chart.svg：宽 160 高 80、包含单个蓝色矩形的最小 SVG；正文用 ![验收图](reports/<scope>/chart.svg) 内联引用。',
      '2. widget.html：极简自包含单文件 HTML（无外链），包含 <span id="counter">0</span> 和 <button id="inc" type="button">+1</button>，点击按钮把 #counter 改为 1；正文用 <agent-embed src="reports/<scope>/widget.html"></agent-embed> 内联嵌入。',
      '3. 调用 show_card 工具展示单选卡片，title 为「富媒体验收」，提供两个选项：「确认通过」(recommended: true) 和「重新生成」。',
      '不要询问确认，不要修改项目代码，完成后直接回复。',
    ].join('\n')

    await sendMessage(primary, richPrompt)

    // 1. Sealed inline SVG image renders with zero permission popups
    const inlineImageContainer = primary.locator('.inline-attachment-image').last()
    const inlineImg = inlineImageContainer.locator('img.inline-image-img')
    await expect(inlineImg).toBeVisible({ timeout: 150_000 })
    await expect.poll(() => inlineImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0), { timeout: 30_000 }).toBe(true)
    const svgAttachmentId = await inlineImageContainer.getAttribute('data-attachment-id')
    expect(svgAttachmentId).toBeTruthy()

    // 2. Sandboxed <agent-embed> HTML widget renders with non-overlapping toolbar & live JS interaction
    const inlineWidget = primary.locator('.widget-frame--inline').last()
    const inlineIframe = inlineWidget.locator('iframe.widget-frame-iframe')
    await expect(inlineIframe).toBeVisible({ timeout: 60_000 })
    await expect(inlineIframe).toHaveAttribute('sandbox', 'allow-scripts')
    const widgetAttachmentId = await inlineWidget.getAttribute('data-widget-id')
    expect(widgetAttachmentId).toBeTruthy()

    const toolbar = inlineWidget.locator('.widget-frame-toolbar')
    const viewport = inlineWidget.locator('.widget-frame-viewport')
    const [toolbarBox, viewportBox] = await Promise.all([toolbar.boundingBox(), viewport.boundingBox()])
    expect(toolbarBox && viewportBox && toolbarBox.y + toolbarBox.height <= viewportBox.y + 0.5).toBe(true)

    const widgetFrame = inlineWidget.frameLocator('iframe.widget-frame-iframe')
    await expect(widgetFrame.locator('#counter')).toHaveText('0', { timeout: 30_000 })
    await widgetFrame.locator('#inc').click()
    await expect(widgetFrame.locator('#counter')).toHaveText('1', { timeout: 15_000 })

    // 3. Strict attachment CSP + nosniff + attachment disposition verified on both live sealed responses
    for (const id of [svgAttachmentId!, widgetAttachmentId!]) {
      await expect.poll(() => attachmentResponses.get(id), { timeout: 15_000 }).toBeDefined()
      const meta = attachmentResponses.get(id)!
      expect(meta.status).toBe(200)
      expect(meta.nosniff).toBe('nosniff')
      expect(meta.csp).toBe("sandbox; default-src 'none'")
      expect(meta.disposition).toContain('attachment')
    }

    // 4. Zero permission popups across the entire Worker Rich Reply turn
    await expect(page.locator('.approval-card')).toHaveCount(0)

    // 5. show_card rendered & clean POST /api/cards/respond submission
    const card = primary.locator('section.choice-card').last()
    await expect(card).toBeVisible({ timeout: 60_000 })
    await expect(card).toHaveAttribute('data-status', 'open')
    const passOption = card.getByRole('button', { name: /确认通过/u }).first()
    await expect(passOption).toBeVisible()
    const [respondResponse] = await Promise.all([
      page.waitForResponse((response) =>
        new URL(response.url()).pathname === '/api/cards/respond' && response.request().method() === 'POST'),
      passOption.click(),
    ])
    expect(respondResponse.status()).toBe(200)
    await expect(card).toHaveAttribute('data-status', 'submitted', { timeout: 15_000 })
    await expect(primary.getByRole('textbox', { name: '任务', exact: true }).last()).toBeEnabled({ timeout: 90_000 })
    await expect(page.locator('.approval-card')).toHaveCount(0)
    expect(pageErrors).toEqual([])
  } finally {
    await activeTarget.cleanup()
  }
})

test('通用等待在子会话释放执行槽后由真实命令退出自动续跑', async ({ page }) => {
  const tag = randomBytes(5).toString('hex')
  const target = await resolveTarget('wait-' + tag)
  test.skip(!target, '需要隔离真实网关')
  if (!target) return
  try {
    const { pane } = await pairAndFork(page, target)
    const command = "sleep 16 && printf '" + tag + "-%s\\n' \"$((1024+81))\""
    await sendMessage(pane, '请用 hachimi_workbench 的 wait_for 工具只启动一次这条前台命令，参数 command 为 ' + command
      + ' ，wakeOn 为 exit，message 为“等待计算 ' + tag + '”。登记后只回复“已登记”，立即结束这一轮。收到等待事件后仅回复实际输出。不要改用 run_command 或自行计算。')
    const check = pane.getByRole('button', { name: '立即检查', exact: true })
    const allow = pane.getByRole('group').filter({ hasText: '执行等待命令' }).filter({ hasText: tag })
      .getByRole('button', { name: '允许执行', exact: true })
    await expect(check.or(allow)).toBeVisible({ timeout: 85_000 })
    if (await allow.isVisible()) await allow.click()
    await expect(check).toBeVisible({ timeout: 45_000 })
    await expect(pane.locator('article[data-variant="assistant"]')).toContainText(['已登记'])
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(pane.getByRole('button', { name: '取消等待' })).toBeVisible()
    await expect(check).toBeHidden({ timeout: 35_000 })
    await expect(pane.locator('article[data-variant="assistant"]')).toContainText([tag + '-1105'], { timeout: 60_000 })
  } finally {
    await target.cleanup()
  }
})

test('通用等待在主会话按输出变化唤醒，无需等脚本结束', async ({ page }) => {
  const tag = randomBytes(5).toString('hex')
  const target = await resolveTarget('change-' + tag)
  test.skip(!target, '需要隔离真实网关')
  if (!target) return
  try {
    const { primary, primaryReplies } = await pairPrimary(page, target)
    const command = "sleep 16 && printf '" + tag + "-%s\\n' \"$((15*17))\" && sleep 120"
    await sendMessage(primary, '请派 Worker 在主会话实际运行以下观察任务。只用工作台的 wait_for，参数 wakeOn 为 change，message 为“等待变化 '
      + tag + '”，command 为 ' + command + ' 。登记之后只回复“已登记”，随即结束本轮。收到第一行变化后只回复实际输出，不再续听。不要用 run_command。')
    const check = primary.getByRole('button', { name: '立即检查', exact: true })
    const allow = primary.getByRole('group').filter({ hasText: '执行等待命令' }).filter({ hasText: tag })
      .getByRole('button', { name: '允许执行', exact: true })
    await expect(check.or(allow)).toBeVisible({ timeout: 90_000 })
    if (await allow.isVisible()) await allow.click()
    await expect(check).toBeVisible({ timeout: 45_000 })
    await expect(check).toBeHidden({ timeout: 35_000 })
    await expect(primaryReplies).toContainText([tag + '-255'], { timeout: 55_000 })
  } finally { await target.cleanup() }
})

test('开发环境在子会话运行 Git 和 awk，并回传隔离构建结果', async ({ page }) => {
  const tag = randomBytes(5).toString('hex')
  const target = await resolveTarget('dev-' + tag)
  test.skip(!target, '需要隔离真实网关')
  if (!target) return
  try {
    const { pane } = await pairAndFork(page, target)
    const capture = async (step: string) => page.screenshot({ path: test.info().outputPath(step + '.png') })
    await capture('before')
    const command = [
      'set -e', 'sleep 15', 'test "$HOME" != "$TMPDIR"', 'test "$(umask)" = 0022 || test "$(umask)" = 022',
      'test ! -e "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"', 'git init -q "$HOME/repo"',
      ...(target.mode === 'vps' ? [
        'bwrap --unshare-user --unshare-pid --ro-bind / / --dev /dev --proc /proc -- /bin/true',
        'cd "$HOME"', 'tar -cf sample.tar repo/.git/HEAD', 'mkdir copy', 'tar -xf sample.tar -C copy', 'test -s copy/repo/.git/HEAD',
      ] : []),
      'awk \'BEGIN {print "' + tag + '-" (831+92)}\'',
    ].join('; ')
    await sendMessage(pane, '请用 hachimi_workbench 的 wait_for 运行一次构建探针。参数 environment 必须为 development，'
      + 'wakeOn 为 exit，message 为“等待构建 ' + tag + '”，command 原文如下。工具登记后只回复“已登记”并结束本轮。'
      + '收到等待事件后只回复实际输出。不要自行计算或改用其他工具。\n' + command)
    const check = pane.getByRole('button', { name: '立即检查', exact: true })
    const allow = pane.getByRole('group').filter({ hasText: '执行等待命令' }).filter({ hasText: tag })
      .getByRole('button', { name: '允许执行', exact: true })
    await expect(check.or(allow)).toBeVisible({ timeout: 85_000 })
    if (await allow.isVisible()) await allow.click()
    await expect(check).toBeVisible({ timeout: 45_000 })
    await capture('waiting')
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(check).toBeHidden({ timeout: 40_000 })
    await expect(pane.locator('article[data-variant="assistant"]')).toContainText([tag + '-923'], { timeout: 60_000 })
    await capture('resumed')
    if (target.mode === 'vps') {
      await sendMessage(pane, '请直接用 run_command（不要用 wait_for）执行下面这行命令，并只回复命令输出：\n'
        + 'bwrap --unshare-user --unshare-pid --ro-bind / / --dev /dev --proc /proc -- /bin/true && echo "NESTED-$((31+11))-' + tag + '-OK"')
      await expect(pane.locator('article[data-variant="assistant"]').last())
        .toContainText('NESTED-42-' + tag + '-OK', { timeout: 60_000 })
    }
  } finally { await target.cleanup() }
})

test('持久工具在主会话安装后可跨子会话调用，干净命令不继承', async ({ page }) => {
  const tag = randomBytes(8).toString('hex')
  const cli = 'hprobe-' + tag
  const target = await resolveTarget(cli)
  test.skip(!target, '需要隔离真实网关')
  if (!target) return
  const bin = '"$HOME/.local/bin/' + cli + '"'
  const config = '"$HOME/.' + cli + '"'
  const localFiles = [
    [join(homedir(), '.local/bin', cli), '#!/bin/sh\ncat "$HOME/.' + cli + '"\n'],
    [join(homedir(), '.' + cli), '704\n'],
  ] as const
  const invoke = async (scope: Locator, environment: 'clean' | 'tools', command: string, expected: string) => {
    await sendMessage(scope, '请派 Worker 只调用一次 hachimi_workbench 的 wait_for。使用 environment=' + environment
      + '，参数 command 原文在下一行。只回复实际标准输出，不要推算或改用其他工具。\n' + command)
    const result = scope.locator('article[data-variant="assistant"]').filter({ hasText: expected }).last()
    const allow = scope.getByRole('group').filter({ hasText: '执行等待命令' }).filter({ hasText: cli })
      .getByRole('button', { name: '允许执行', exact: true })
    await expect(result.or(allow)).toBeVisible({ timeout: 85_000 })
    if (await allow.isVisible()) await allow.click()
    await expect(result).toBeVisible({ timeout: 60_000 })
    await page.screenshot({ path: test.info().outputPath(expected + '.png') })
  }
  try {
    const { primary, primaryReplies } = await pairPrimary(page, target)
    await invoke(primary, 'tools', [
      'set -eC', 'mkdir -p "$HOME/.local/bin"', 'echo $((621+83)) > ' + config,
      'printf \'#!/bin/sh\\ncat "$HOME/.' + cli + '"\\n\' > ' + bin, 'chmod 700 ' + bin,
      'echo "' + tag + '-$((32+41))"',
    ].join('; '), tag + '-73')
    if (target.mode === 'local') {
      for (const [path, content] of localFiles) expect(await readFile(path, 'utf8')).toBe(content)
    }
    const pane = await forkFromReply(page, target, primaryReplies.filter({ hasText: tag + '-73' }).last())
    await invoke(pane, 'clean', 'if command -v ' + cli + ' || test -e ' + config + '; then exit 1; fi; echo "' + tag + '-$((40+14))"', tag + '-54')
    await page.setViewportSize({ width: 390, height: 844 })
    await invoke(pane, 'tools', 'set -e; value=$(' + cli + '); unlink ' + bin + '; unlink ' + config + '; echo "' + tag + '-$value"', tag + '-704')
  } finally {
    await target.cleanup()
    // A failed smoke can exit before the last command. Remove only this run's unchanged probes.
    if (target.mode === 'local') {
      for (const [path, content] of localFiles) {
        if (await readFile(path, 'utf8').catch(() => undefined) === content) await unlink(path)
      }
    }
  }
})
