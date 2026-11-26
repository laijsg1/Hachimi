import { expect } from '@playwright/test'
import { openDot, test } from './fixtures/isolated-gateway.ts'

test('Dot composer guards IME Enter and sends via plain Enter or the send button', async ({ page, gateway }, testInfo) => {
  await openDot(page, gateway.url)
  const composer = page.getByRole('textbox', { name: '任务' })
  const messages = page.getByRole('list', { name: '消息' }).getByRole('listitem')
  const send = page.getByRole('button', { name: '发送' })
  await expect(composer).toHaveCSS('font-size', '16px')
  await expect(composer).not.toBeFocused()
  await expect(send).toBeDisabled()
  await expect(messages).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('empty.png') })

  await composer.fill('整理网页资料')
  await composer.dispatchEvent('compositionstart')
  await composer.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })
  await expect(messages).toHaveCount(0)
  await expect(composer).toHaveValue('整理网页资料')
  await page.screenshot({ path: testInfo.outputPath('composing.png') })

  await composer.dispatchEvent('compositionend')
  await composer.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })
  await expect(messages).toHaveCount(0)
  await composer.press('Shift+Enter')
  await expect(composer).toHaveValue('整理网页资料\n')
  await composer.press('Enter')
  await expect(messages).toHaveText(['整理网页资料'])
  await expect(composer).toHaveValue('')
  await page.screenshot({ path: testInfo.outputPath('sent.png') })

  await expect(page.getByText('任务已停止', { exact: true })).toBeVisible()
  await composer.fill('保存报告')
  await send.click()
  await expect(messages).toHaveText(['整理网页资料', '保存报告'])
})
