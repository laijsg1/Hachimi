import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { expect } from '@playwright/test'
import { openDot, test } from './fixtures/isolated-gateway.ts'

const receiptRaw = '好的，我来处理一下。'
const ambientRaw = '已连接「Gmail」，支持后台只读感知与近 60 天历史回扫。可在下方卡片直接批准或暂不开启，不会执行任何写入操作。'
const manualRaw = '手动试跑例程 · 每日简报'
const scheduledRaw = '定时触发例程 · Weekly · Ops'
const steeredRaw = '后台任务：已改向'
const stoppedRaw = '后台任务：已停止'
const brokerTargetRaw = [
  '目标服务：Gmail',
  '操作内容：发送邮件（GMAIL_SEND_EMAIL）',
  '涉及字段：f1, f2, f3, f4, f5, f6, f7, apiKey, f9',
  '参数预览：f1: Weekly Sync；f2: alice@example.com；f3: 原文；保留；f4: 4；f5: 5；f6: 6；f7: 7；apiKey: [已隐藏]；…及其他 1 个字段',
  '确认原因：该操作将向外部服务写入或修改数据，需要你确认后再执行。',
].join('\n')

async function installBootstrapFixture(page: Page) {
  await page.route('**/api/primary/bootstrap*', async (route) => {
    const response = await route.fetch()
    const body = await response.json() as {
      session: { id: string }
      tailMessages: Array<Record<string, unknown>>
      syncedSeq: number
      oldestLoadedSeq: number
      pendingPermissions: Array<Record<string, unknown>>
    }
    const baseSeq = Math.max(body.syncedSeq, 10)
    const now = Date.now()
    const injectedMessages = [
      {
        id: 'r2-receipt-1',
        sessionId: body.session.id,
        seq: baseSeq + 1,
        turnId: 'r2-turn-worker',
        localId: null,
        role: 'assistant',
        kind: 'receipt',
        text: receiptRaw,
        attachments: [],
        createdAtMs: now - 50_000,
      },
      {
        id: 'r2-steered-1',
        sessionId: body.session.id,
        seq: baseSeq + 2,
        turnId: 'r2-turn-worker',
        localId: null,
        role: 'system',
        kind: 'system_notice',
        text: steeredRaw,
        attachments: [],
        createdAtMs: now - 40_000,
      },
      {
        id: 'r2-stopped-1',
        sessionId: body.session.id,
        seq: baseSeq + 3,
        turnId: 'r2-turn-worker',
        localId: null,
        role: 'system',
        kind: 'system_notice',
        text: stoppedRaw,
        attachments: [],
        createdAtMs: now - 35_000,
      },
      {
        id: 'r2-ambient-1',
        sessionId: body.session.id,
        seq: baseSeq + 4,
        turnId: null,
        localId: null,
        role: 'system',
        kind: 'system_notice',
        text: ambientRaw,
        attachments: [],
        createdAtMs: now - 30_000,
      },
      {
        id: 'r2-manual-1',
        sessionId: body.session.id,
        seq: baseSeq + 5,
        turnId: 'r2-turn-manual',
        localId: null,
        role: 'system',
        kind: 'system_notice',
        text: manualRaw,
        attachments: [],
        createdAtMs: now - 20_000,
      },
      {
        id: 'r2-scheduled-1',
        sessionId: body.session.id,
        seq: baseSeq + 6,
        turnId: 'r2-turn-sched',
        localId: null,
        role: 'system',
        kind: 'system_notice',
        text: scheduledRaw,
        attachments: [],
        createdAtMs: now - 10_000,
      },
    ]
    const injectedPermission = {
      id: 'r2-perm-broker-1',
      sessionId: body.session.id,
      turnId: 'r2-turn-broker',
      toolCallId: 'r2-tool-1',
      action: '执行外部应用写入',
      targetSummary: brokerTargetRaw,
      options: [
        { optionId: 'allow', kind: 'allow_once' },
        { optionId: 'reject', kind: 'reject_once' },
      ],
      status: 'pending',
      createdAtMs: now - 5_000,
      expiresAtMs: now + 300_000,
      runEpoch: 'r2-epoch-1',
    }
    return route.fulfill({
      status: response.status(),
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({
        ...body,
        tailMessages: [...body.tailMessages, ...injectedMessages],
        syncedSeq: baseSeq + 6,
        oldestLoadedSeq: body.oldestLoadedSeq > 0 ? body.oldestLoadedSeq : baseSeq + 1,
        pendingPermissions: [...body.pendingPermissions, injectedPermission],
      }),
    })
  })
}

async function applyLocaleAndTheme(page: Page, locale: 'en' | 'zh-CN', theme: 'light' | 'dark') {
  await page.evaluate(({ nextLocale, nextTheme }) => {
    localStorage.setItem('hachimi.language', nextLocale)
    const raw = localStorage.getItem('hachimi.preferences')
    if (raw) {
      const prefs = JSON.parse(raw) as Record<string, unknown>
      prefs.theme = nextTheme
      localStorage.setItem('hachimi.preferences', JSON.stringify(prefs))
    }
  }, { nextLocale: locale, nextTheme: theme })
  await page.reload()
  await expect(page.getByRole('textbox', { name: locale === 'en' ? 'Message' : '任务' })).toBeEditable()
}

test.describe('R2 i18n visual regressions (R2-1..R2-4)', () => {
  test.use({ scenario: 'browser-timeline' })

  test('localizes broker preview, Ambient OAuth, routine, and worker-lifecycle notices independently across isolated contexts', async ({ browser, page, gateway }, info) => {
    const mobile = info.project.name.includes('iPhone') || Boolean(info.project.use.isMobile)
    const visualOut = process.env.HACHIMI_VISUAL_OUT
    const consoleErrors: string[] = []
    page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
    page.on('pageerror', (err) => consoleErrors.push(err.message))

    await installBootstrapFixture(page)
    await openDot(page, gateway)
    await applyLocaleAndTheme(page, 'en', mobile ? 'dark' : 'light')

    const permCard = page.locator('.approval-card').first()
    await expect(permCard).toBeVisible()
    await expect(permCard).toContainText('Target service: Gmail')
    await expect(permCard).toContainText(
      'Parameter preview: f1: Weekly Sync; f2: alice@example.com; f3: 原文；保留; f4: 4; f5: 5; f6: 6; f7: 7; apiKey: [Redacted]; …and 1 more field',
    )

    const receipt = page.locator('article[data-kind="receipt"]').first()
    await expect(receipt).toHaveText('Got it, on it.')

    const notices = page.locator('article[data-kind="system_notice"]')
    await expect(notices).toHaveCount(5)
    await expect(notices.nth(0)).toContainText('Background task: Steered')
    await expect(notices.nth(1)).toContainText('Background task: Stopped')
    await expect(notices.nth(2)).toContainText(
      'Gmail is connected. You can enable read-only background awareness and history backfill, or choose Not Now. No data will be modified.',
    )
    await expect(notices.nth(3)).toContainText('Manual routine run · 每日简报')
    await expect(notices.nth(4)).toContainText('Scheduled routine run · Weekly · Ops')
    await expect(notices.nth(0).locator('.message-actions')).toHaveCount(0)

    const overflowEn = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(overflowEn).toBe(0)

    const tag = mobile ? 'mobile-dark-en' : 'desktop-light-en'
    await page.screenshot({ path: visualOut ? join(visualOut, `${tag}.png`) : info.outputPath(`${tag}.png`) })

    // Desktop also verifies a second isolated browser context connected to the SAME gateway in zh-CN
    if (!mobile) {
      const zhContext = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      const zhPage = await zhContext.newPage()
      const zhErrors: string[] = []
      zhPage.on('console', (msg) => { if (msg.type() === 'error') zhErrors.push(msg.text()) })
      zhPage.on('pageerror', (err) => zhErrors.push(err.message))
      try {
        await installBootstrapFixture(zhPage)
        await openDot(zhPage, gateway)
        await applyLocaleAndTheme(zhPage, 'zh-CN', 'light')

        const zhPermCard = zhPage.locator('.approval-card').first()
        await expect(zhPermCard).toContainText('参数预览：f1: Weekly Sync；f2: alice@example.com；f3: 原文；保留')
        const zhNotices = zhPage.locator('article[data-kind="system_notice"]')
        await expect(zhNotices.nth(0)).toContainText(steeredRaw)
        await expect(zhNotices.nth(1)).toContainText(stoppedRaw)
        await expect(zhNotices.nth(2)).toContainText(ambientRaw)
        await expect(zhNotices.nth(3)).toContainText(manualRaw)
        await expect(zhNotices.nth(4)).toContainText(scheduledRaw)

        // Live locale switch + reload/reconnect on EN context must not alter zhContext
        await applyLocaleAndTheme(page, 'zh-CN', 'light')
        await expect(notices.nth(0)).toContainText(steeredRaw)
        await applyLocaleAndTheme(page, 'en', 'light')
        await expect(notices.nth(0)).toContainText('Background task: Steered')
        await expect(zhNotices.nth(0)).toContainText(steeredRaw)

        const overflowZh = await zhPage.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
        expect(overflowZh).toBe(0)
        await zhPage.screenshot({
          path: visualOut ? join(visualOut, 'desktop-light-zh.png') : info.outputPath('desktop-light-zh.png'),
        })
        expect(zhErrors).toEqual([])
      } finally {
        await zhContext.close()
      }
    }

    expect(consoleErrors).toEqual([])
  })
})
