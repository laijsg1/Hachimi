import { readFile } from 'node:fs/promises'
import { expect } from '@playwright/test'
import { openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/5E8AAAAASUVORK5CYII=', 'base64')

test('上传图片与文本，预览和移除，纯附件发送后鉴权下载', async ({ page, gateway }, info) => {
  await openDot(page, gateway.url)
  const attach = page.getByRole('button', { name: '添加附件' })
  const pickerEvent = page.waitForEvent('filechooser')
  await attach.click()
  await (await pickerEvent).setFiles([{ name: 'pixel.png', mimeType: 'image/png', buffer: png }])
  const composer = page.getByRole('textbox', { name: '任务' })
  await composer.evaluate((input) => {
    const dataTransfer = new DataTransfer()
    dataTransfer.items.add(new File(['工作台文本附件'], '说明.txt', { type: 'text/plain' }))
    input.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }))
  })
  await composer.evaluate((input) => {
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File(['待移除'], '删掉.txt', { type: 'text/plain' }))
    input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }))
  })
  const drafts = page.getByRole('list', { name: '待发送附件' })
  await expect(drafts.getByRole('listitem')).toHaveCount(3)
  await composer.evaluate((input) => {
    const dataTransfer = new DataTransfer()
    dataTransfer.items.add(new File(['超出上限'], '第四个.txt', { type: 'text/plain' }))
    input.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }))
  })
  await expect(page.getByRole('alert')).toContainText('每条消息最多添加 3 个附件')
  await drafts.getByRole('button', { name: '移除 删掉.txt' }).click()
  await expect(drafts.getByRole('listitem')).toHaveCount(2)
  await expect(drafts.locator('img')).toHaveAttribute('src', /^blob:/u)
  await expect(composer).toHaveValue('')
  const send = page.getByRole('button', { name: '发送' })
  await expect(send).toBeEnabled()
  await page.screenshot({ path: info.outputPath('attachment-drafts.png') })
  const admission = page.waitForResponse((response) => response.request().method() === 'POST'
    && new URL(response.url()).pathname === '/api/primary/messages')
  const preview = page.waitForResponse((response) => response.request().method() === 'GET'
    && new URL(response.url()).pathname.startsWith('/api/attachments/'))
  await send.click()
  const accepted = await admission
  expect(accepted.ok()).toBe(true)
  expect(accepted.request().postDataJSON()).toEqual({ localId: expect.any(String), attachmentIds: [expect.any(String), expect.any(String)] })
  expect((await preview).request().headers().authorization).toMatch(/^Bearer /u)
  await expect(drafts).toHaveCount(0)
  const thread = page.getByRole('list', { name: '消息' })
  const thumbnail = thread.getByRole('img', { name: 'pixel.png' })
  await expect(thumbnail).toHaveAttribute('src', /^blob:/u)
  await expect.poll(() => thumbnail.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1)
  await page.screenshot({ path: info.outputPath('attachment-message.png') })

  for (const [name, bytes] of [['说明.txt', Buffer.from('工作台文本附件')], ['pixel.png', png]] as const) {
    const pending = page.waitForEvent('download')
    await thread.getByRole('button', { name: '下载 ' + name }).click()
    const download = await pending
    expect(download.suggestedFilename()).toBe(name)
    expect(await readFile(await download.path())).toEqual(bytes)
  }
  await page.reload()
  await waitForConnected(page)
  await expect(thread.getByRole('button', { name: '下载 说明.txt' })).toBeVisible()
})
