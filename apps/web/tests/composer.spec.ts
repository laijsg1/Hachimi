import { expect } from '@playwright/test'
import { openDot, test } from './fixtures/isolated-gateway.ts'

test('输入框保护中文 IME 并支持 Enter 与点击发送', async ({ page, gateway }, info) => {
  await openDot(page, gateway)
  const composer = page.getByRole('textbox', { name: '任务' })
  const messages = page.getByRole('list', { name: '消息' })
  const send = page.getByRole('button', { name: '发送' })
  await expect(composer).toHaveCSS('font-size', page.viewportSize()?.width === 390 ? '16px' : '15px')
  await expect(composer).toHaveAttribute('placeholder', '给 Hachimi 发消息')
  expect(await page.locator('main').evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()?.width ?? 0)
  const line = page.locator('.composer-line')
  expect((await line.boundingBox())?.height).toBe(46)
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
  const singleLine = await composer.evaluate((element) => element.clientHeight)
  await composer.press('Shift+Enter')
  await expect(composer).toHaveValue('整理网页资料\n')
  await expect.poll(() => composer.evaluate((element) => element.clientHeight)).toBeGreaterThan(singleLine)
  if (info.project.use.isMobile) {
    await composer.press('Enter')
    await expect(composer).toHaveValue('整理网页资料\n\n')
    await expect(messages.getByRole('listitem')).toHaveCount(0)
    await send.click()
  } else {
    await composer.press('Enter')
  }
  await expect(messages.getByText('整理网页资料', { exact: true })).toBeVisible()
  await expect(composer).toHaveValue('')
  if (info.project.use.isMobile) await expect(composer).not.toBeFocused()
  else await expect(composer).toBeFocused()
  await expect.poll(() => composer.evaluate((element) => element.clientHeight)).toBe(singleLine)
  const user = messages.getByRole('article').filter({ hasText: '整理网页资料' }).first()
  await expect(user.getByRole('button', { name: '复制', exact: true })).toHaveCount(1)
  await expect(user.locator('.thread-bubble').getByRole('button', { name: '复制', exact: true })).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('sent.png') })

  await composer.fill('保存报告')
  await send.click()
  await expect(messages.getByText('保存报告', { exact: true })).toBeVisible()
  if (info.project.use.isMobile) await expect(composer).not.toBeFocused()
  else await expect(composer).toBeFocused()

  await composer.fill('确认最终清单')
  await send.click()
  await expect(messages.getByText('确认最终清单', { exact: true })).toBeVisible()
  await expect(composer).toHaveValue('')
  for (const text of ['整理网页资料', '保存报告', '确认最终清单']) {
    await expect(messages.getByText(text, { exact: true })).toBeVisible()
  }
  if (info.project.use.isMobile) await expect(composer).not.toBeFocused()
  else await expect(composer).toBeFocused()
})

test('欢迎页不显示预设建议按钮，可直接输入并发送任务', async ({ page, gateway }, info) => {
  await openDot(page, gateway)
  await expect(page.getByRole('heading', { name: '今天想做什么？' })).toBeVisible()
  for (const label of ['整理网页资料', '比较几个选项', '起草一份报告']) {
    await expect(page.getByRole('button', { name: label, exact: true })).toHaveCount(0)
  }
  const composer = page.getByRole('textbox', { name: '任务' })
  const messages = page.getByRole('list', { name: '消息' })
  await expect(messages.getByRole('listitem')).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('welcome-empty.png') })
  const text = '帮我查阅城市公共自行车资料'
  await composer.fill(text)
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(messages.getByText(text, { exact: true })).toHaveCount(1)
  await expect(page.getByRole('heading', { name: '今天想做什么？' })).toHaveCount(0)
  await expect(composer).toHaveValue('')
})
