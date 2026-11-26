import { expect } from '@playwright/test'
import { openDot, test } from './fixtures/isolated-gateway.ts'

test('输入框保护中文 IME 并支持 Enter 与点击发送', async ({ page, gateway }, info) => {
  await openDot(page, gateway.url)
  const composer = page.getByRole('textbox', { name: '任务' })
  const messages = page.getByRole('list', { name: '消息' })
  const send = page.getByRole('button', { name: '发送' })
  await expect(composer).toHaveCSS('font-size', '16px')
  await expect(composer).not.toBeFocused()
  await expect(send).toBeDisabled()
  await expect(messages.getByRole('listitem')).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('empty.png') })

  await composer.fill('整理网页资料')
  await composer.dispatchEvent('compositionstart')
  await composer.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })
  await expect(messages.getByRole('listitem')).toHaveCount(0)
  await expect(composer).toHaveValue('整理网页资料')
  await page.screenshot({ path: info.outputPath('composing.png') })

  await composer.dispatchEvent('compositionend')
  await composer.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })
  await expect(messages.getByRole('listitem')).toHaveCount(0)
  await composer.press('Shift+Enter')
  await expect(composer).toHaveValue('整理网页资料\n')
  await composer.press('Enter')
  await expect(messages.getByText('整理网页资料', { exact: true })).toBeVisible()
  await expect(composer).toHaveValue('')
  await page.screenshot({ path: info.outputPath('sent.png') })

  await composer.fill('保存报告')
  await send.click()
  await expect(messages.getByText('保存报告', { exact: true })).toBeVisible()
})
