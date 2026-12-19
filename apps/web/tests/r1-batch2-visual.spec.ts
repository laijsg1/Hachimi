import { join } from 'node:path'
import { expect } from '@playwright/test'
import { navigate, openDot, test } from './fixtures/isolated-gateway.ts'

test.describe('R1 batch 2 UI regressions', () => {
  test.use({ scenario: 'browser-timeline' })

  test('renders grapheme-safe approval title, localized deterministic receipt, and unavailable consolidation hint', async ({ page, gateway }, info) => {
    const mobile = info.project.name.includes('iPhone') || Boolean(info.project.use.isMobile)
    const tag = mobile ? 'mobile-dark-en' : 'desktop-light-zh'
    const visualOut = process.env.HACHIMI_VISUAL_OUT
    const consoleErrors: string[] = []
    page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
    page.on('pageerror', (err) => consoleErrors.push(err.message))

    let consolidatePosts = 0
    await page.route('**/api/memory/consolidate', (route) => {
      consolidatePosts += 1
      return route.fulfill({ status: 503, body: JSON.stringify({ error: '记忆整理模型不可用' }) })
    })
    await page.route('**/api/v2/capabilities*', async (route) => {
      const response = await route.fetch()
      const body = await response.json() as Record<string, unknown>
      expect(body.memoryConsolidationEnabled).toBe(true)
      return route.fulfill({
        response,
        body: JSON.stringify({ ...body, memoryConsolidationEnabled: false }),
      })
    })

    await openDot(page, gateway)
    if (mobile) {
      await page.evaluate(() => {
        localStorage.setItem('hachimi.language', 'en')
        const raw = localStorage.getItem('hachimi.preferences')
        if (raw) {
          const prefs = JSON.parse(raw) as Record<string, unknown>
          prefs.theme = 'dark'
          localStorage.setItem('hachimi.preferences', JSON.stringify(prefs))
        }
      })
      await page.reload()
      await expect(page.getByRole('textbox', { name: 'Message' })).toBeEditable()
    }

    const longPrompt = '拒绝确认测试 帮我给 leasing@harborview-residences.test 发一封简短邮件，主题 Re: Lease renewal Unit 14B 确认续约条款与最终截止时间 👩‍💻🇨🇳 补充说明超出九十六字截断验证'
    const composer = page.getByRole('textbox', { name: mobile ? 'Message' : '任务' })
    await composer.fill(longPrompt)
    await page.getByRole('button', { name: mobile ? 'Send' : '发送', exact: true }).click()

    const receipt = page.locator('article[data-kind="receipt"]').first()
    await expect(receipt).toBeVisible()
    await expect(receipt).toHaveText(mobile ? 'Got it, on it.' : '好的，我来处理一下。')

    const permCard = page.locator('.approval-card').first()
    await expect(permCard).toBeVisible()
    await expect(permCard).toContainText('…')

    const chatOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(chatOverflow).toBe(0)
    await page.screenshot({ path: visualOut ? join(visualOut, `${tag}-chat.png`) : info.outputPath(`${tag}-chat.png`) })

    if (mobile) {
      await page.getByRole('button', { name: /Settings & Management/u }).click()
      await page.getByRole('button', { name: 'Memory', exact: true }).click()
    } else {
      await navigate(page, '记忆')
    }
    const dialog = page.getByRole('dialog', { name: mobile ? 'Memory' : '记忆', exact: true })
    const btn = dialog.getByRole('button', { name: mobile ? 'Consolidate now' : '立即整理' })
    await expect(btn).toBeDisabled()
    await expect(dialog).toContainText(
      mobile ? 'Memory consolidation is unavailable on this gateway.' : '当前网关未启用记忆整理模型。',
    )
    const memOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(memOverflow).toBe(0)
    await page.screenshot({ path: visualOut ? join(visualOut, `${tag}-memory.png`) : info.outputPath(`${tag}-memory.png`) })

    expect(consolidatePosts).toBe(0)
    expect(consoleErrors).toEqual([])
  })
})
