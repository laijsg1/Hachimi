import { join } from 'node:path'
import { replyPreview } from '@hachimi/protocol'
import type { Page } from '@playwright/test'
import { expect } from '@playwright/test'
import { openDot, test } from './fixtures/isolated-gateway.ts'

const zhAlertText = '【重要提醒 · Gmail】\nPayment gateway timeout\nEU P99 latency > 8s'
const enAlertText = '[Important Alerts · Slack] (2)\n1. SEV1 Checkout\n5xx rate at 38%\n\n2. Rollback Ready\nConfirm cutover'
const userRawText = '> 【重要提醒 · Gmail】请保留原文'

const zhAlertPreview = replyPreview(zhAlertText)
const enAlertPreview = replyPreview(enAlertText)
const userPreview = replyPreview(userRawText)

async function installBilingualQuoteBootstrap(page: Page) {
  await page.route('**/api/primary/bootstrap*', async (route) => {
    const response = await route.fetch()
    const body = await response.json() as {
      session: { id: string }
      tailMessages: Array<Record<string, unknown>>
      syncedSeq: number
      oldestLoadedSeq: number
    }
    const baseSeq = Math.max(body.syncedSeq, 10)
    const now = Date.now()
    const injectedMessages = [
      {
        id: 'r4-alert-zh',
        sessionId: body.session.id,
        seq: baseSeq + 1,
        turnId: null,
        localId: null,
        role: 'assistant',
        text: zhAlertText,
        attachments: [],
        createdAtMs: now - 50_000,
        ambientAlert: {
          sourceLabel: 'Gmail',
          items: [{
            recordId: 'rec-zh-1',
            sourceGrantId: '11111111-1111-4111-8111-111111111111',
            grantGeneration: 1,
            sourceLabel: 'Gmail',
            title: 'Payment gateway timeout',
            summary: 'EU P99 latency > 8s',
            urgency: 'high',
            receivedAtMs: now - 50_000,
          }],
        },
      },
      {
        id: 'r4-reply-zh',
        sessionId: body.session.id,
        seq: baseSeq + 2,
        turnId: 'r4-turn-1',
        localId: null,
        role: 'user',
        text: 'Please check the original Gmail thread.',
        replyTo: { id: 'r4-alert-zh', role: 'assistant', turnId: null, previewText: zhAlertPreview },
        attachments: [],
        createdAtMs: now - 40_000,
      },
      {
        id: 'r4-alert-en',
        sessionId: body.session.id,
        seq: baseSeq + 3,
        turnId: null,
        localId: null,
        role: 'assistant',
        text: enAlertText,
        attachments: [],
        createdAtMs: now - 30_000,
        ambientAlert: {
          sourceLabel: 'Slack',
          items: [
            {
              recordId: 'rec-en-1',
              sourceGrantId: '22222222-2222-4222-8222-222222222222',
              grantGeneration: 2,
              sourceLabel: 'Slack',
              title: 'SEV1 Checkout',
              summary: '5xx rate at 38%',
              urgency: 'high',
              receivedAtMs: now - 30_000,
            },
            {
              recordId: 'rec-en-2',
              sourceGrantId: '22222222-2222-4222-8222-222222222222',
              grantGeneration: 2,
              sourceLabel: 'Slack',
              title: 'Rollback Ready',
              summary: 'Confirm cutover',
              urgency: 'medium',
              receivedAtMs: now - 29_000,
            },
          ],
        },
      },
      {
        id: 'r4-reply-en',
        sessionId: body.session.id,
        seq: baseSeq + 4,
        turnId: 'r4-turn-2',
        localId: null,
        role: 'user',
        text: 'Acknowledge Slack incident.',
        replyTo: { id: 'r4-alert-en', role: 'assistant', turnId: null, previewText: enAlertPreview },
        attachments: [],
        createdAtMs: now - 20_000,
      },
      {
        id: 'r4-user-literal',
        sessionId: body.session.id,
        seq: baseSeq + 5,
        turnId: 'r4-turn-3',
        localId: null,
        role: 'user',
        text: userRawText,
        attachments: [],
        createdAtMs: now - 15_000,
      },
      {
        id: 'r4-reply-user',
        sessionId: body.session.id,
        seq: baseSeq + 6,
        turnId: 'r4-turn-4',
        localId: null,
        role: 'user',
        text: 'Following up on my literal note.',
        replyTo: { id: 'r4-user-literal', role: 'user', turnId: 'r4-turn-3', previewText: userPreview },
        attachments: [],
        createdAtMs: now - 10_000,
      },
    ]

    return route.fulfill({
      status: response.status(),
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({
        ...body,
        tailMessages: [...body.tailMessages, ...injectedMessages],
        syncedSeq: baseSeq + 6,
        oldestLoadedSeq: body.oldestLoadedSeq > 0 ? body.oldestLoadedSeq : baseSeq + 1,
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

test.describe('R4 batch 1 bilingual Ambient Alert quote localization', () => {
  test.use({ scenario: 'browser-timeline' })

  test('renders both zh-source and en-source Ambient Alert quotes independently across isolated contexts while preserving user quotes', async ({ browser, page, gateway }, info) => {
    const mobile = info.project.name.includes('iPhone') || Boolean(info.project.use.isMobile)
    const visualOut = process.env.HACHIMI_VISUAL_OUT
    const consoleErrors: string[] = []
    page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
    page.on('pageerror', (err) => consoleErrors.push(err.message))

    await installBilingualQuoteBootstrap(page)
    await openDot(page, gateway)
    await applyLocaleAndTheme(page, 'en', mobile ? 'dark' : 'light')

    const enQuoteFromZh = page.locator('li[data-message-id="r4-reply-zh"] .thread-quote')
    const enQuoteFromEn = page.locator('li[data-message-id="r4-reply-en"] .thread-quote')
    const enQuoteFromUser = page.locator('li[data-message-id="r4-reply-user"] .thread-quote')

    await expect(enQuoteFromZh).toHaveText('[Important Alert · Gmail] Payment gateway timeout EU P99 latency > 8s')
    await expect(enQuoteFromEn).toHaveText('[Important Alerts · Slack] (2) SEV1 Checkout 5xx rate at 38% Rollback Ready Confirm cutover')
    await expect(enQuoteFromUser).toHaveText(userPreview)

    const overflowEn = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(overflowEn).toBe(0)
    const tag = mobile ? 'r4-quotes-mobile-dark-en' : 'r4-quotes-desktop-light-en'
    await page.screenshot({ path: visualOut ? join(visualOut, `${tag}.png`) : info.outputPath(`${tag}.png`) })

    // Desktop also verifies a second isolated browser context connected to the SAME gateway in zh-CN
    if (!mobile) {
      const zhContext = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      const zhPage = await zhContext.newPage()
      const zhErrors: string[] = []
      zhPage.on('console', (msg) => { if (msg.type() === 'error') zhErrors.push(msg.text()) })
      zhPage.on('pageerror', (err) => zhErrors.push(err.message))
      try {
        await installBilingualQuoteBootstrap(zhPage)
        await openDot(zhPage, gateway)
        await applyLocaleAndTheme(zhPage, 'zh-CN', 'light')

        const zhQuoteFromZh = zhPage.locator('li[data-message-id="r4-reply-zh"] .thread-quote')
        const zhQuoteFromEn = zhPage.locator('li[data-message-id="r4-reply-en"] .thread-quote')
        const zhQuoteFromUser = zhPage.locator('li[data-message-id="r4-reply-user"] .thread-quote')

        await expect(zhQuoteFromZh).toHaveText(zhAlertPreview)
        await expect(zhQuoteFromEn).toHaveText('【重要提醒 · Slack】（共 2 条） SEV1 Checkout 5xx rate at 38% Rollback Ready Confirm cutover')
        await expect(zhQuoteFromUser).toHaveText(userPreview)

        // Live locale switch + reload on EN context must NOT affect zhContext
        await applyLocaleAndTheme(page, 'zh-CN', 'light')
        await expect(enQuoteFromZh).toHaveText(zhAlertPreview)
        await applyLocaleAndTheme(page, 'en', 'light')
        await expect(enQuoteFromZh).toHaveText('[Important Alert · Gmail] Payment gateway timeout EU P99 latency > 8s')
        await expect(zhQuoteFromZh).toHaveText(zhAlertPreview)

        const overflowZh = await zhPage.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
        expect(overflowZh).toBe(0)
        await zhPage.screenshot({
          path: visualOut ? join(visualOut, 'r4-quotes-desktop-light-zh.png') : info.outputPath('r4-quotes-desktop-light-zh.png'),
        })
        expect(zhErrors).toEqual([])
      } finally {
        await zhContext.close()
      }
    }

    expect(consoleErrors).toEqual([])
  })
})
