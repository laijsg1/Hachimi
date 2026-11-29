import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { primaryBootstrapSchema } from '@hachimi/protocol'
import { expect } from '@playwright/test'
import { openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/5E8AAAAASUVORK5CYII=', 'base64')

test('上传图片与文本，预览和移除，纯附件发送后鉴权下载', async ({ page, gateway }, info) => {
  await openDot(page, gateway)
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
  await send.click()
  const accepted = await admission
  expect(accepted.ok()).toBe(true)
  expect(accepted.request().postDataJSON()).toEqual({ localId: expect.any(String), attachmentIds: [expect.any(String), expect.any(String)] })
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
  const preview = page.waitForResponse((response) => response.request().method() === 'GET'
    && new URL(response.url()).pathname.startsWith('/api/attachments/')
    && new URL(response.url()).searchParams.get('preview') === '1')
  await page.reload()
  await waitForConnected(page)
  expect((await preview).request().headers().authorization).toMatch(/^Bearer /u)
  await expect(thread.getByRole('img', { name: 'pixel.png' })).toHaveAttribute('src', /^blob:/u)
  await expect(thread.getByRole('button', { name: '下载 说明.txt' })).toBeVisible()
})

test.describe('助手生成的报告', () => {
  test.use({ scenario: 'browser-timeline' })

  test('点击助手正文中的封存链接，以 Bearer 鉴权下载真实报告字节', async ({ page, gateway }, info) => {
    await openDot(page, gateway)
    const expected = Buffer.from('# 调研报告\n\n- 已核对两份资料。\n')
    const thread = page.getByRole('list', { name: '消息' })
    await page.getByRole('textbox', { name: '任务' }).fill('生成调研报告')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    const inline = thread.locator('article[data-variant="assistant"] .dot-markdown')
      .getByRole('button', { name: '下载调研报告', exact: true })
    await expect(inline).toBeVisible()
    const { tailMessages } = primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
    const report = tailMessages.find((message) => message.kind === 'worker_result')
    expect(report?.attachments).toHaveLength(1)
    const attachment = report!.attachments[0]!
    expect(attachment).toMatchObject({ name: 'summary.md', url: '/api/attachments/' + attachment.id })
    expect(report!.text).toBe('[下载调研报告](' + attachment.url + ')')
    expect(await readFile(join(gateway.workspace, 'reports', report!.turnId!, 'summary.md'))).toEqual(expected)

    const requests: { navigation: boolean; authorization?: string }[] = []
    const unauthorized: string[] = []
    page.on('request', (request) => {
      if (/^\/(?:api\/(?:attachments|workspace\/files)|reports)\//u.test(new URL(request.url()).pathname)) {
        requests.push({ navigation: request.isNavigationRequest(), authorization: request.headers().authorization })
      }
    })
    page.on('response', (response) => { if (response.status() === 401) unauthorized.push(response.url()) })
    const originalUrl = page.url()
    const response = page.waitForResponse(gateway.url + attachment.url)
    const download = page.waitForEvent('download')
    await inline.click()
    expect((await response).status()).toBe(200)
    const saved = await download
    expect(saved.suggestedFilename()).toBe('summary.md')
    expect(await readFile(await saved.path())).toEqual(expected)
    expect(requests).toEqual([{ navigation: false, authorization: expect.stringMatching(/^Bearer /u) }])
    expect(unauthorized).toEqual([])
    await expect(page).toHaveURL(originalUrl)
    await page.screenshot({ path: info.outputPath('assistant-inline-report.png') })
  })
})

test('拒绝非法文件与超限附件，保留原有草稿和有效附件', async ({ page, gateway }, info) => {
  await openDot(page, gateway)
  const composer = page.getByRole('textbox', { name: '任务' })
  const draft = '保留这条草稿'
  await composer.fill(draft)
  const drafts = page.getByRole('list', { name: '待发送附件' })
  const picker = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: '添加附件' }).click()
  const uploadError = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/attachments'
    && response.status() === 415)
  await (await picker).setFiles([
    { name: '说明.txt', mimeType: 'text/plain', buffer: Buffer.from('有效附件') },
    { name: 'bad.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([0, 255, 0]) },
    { name: 'too-large.txt', mimeType: 'text/plain', buffer: Buffer.alloc(256 * 1024 + 1, 97) },
  ])
  await uploadError
  await expect(drafts.getByRole('alert')).toHaveText(['请选择受支持的图片、PDF 或 UTF-8 文本', '文件大小超限'])
  await expect(composer).toHaveValue(draft)
  await page.screenshot({ path: info.outputPath('attachment-validation.png') })
  for (const name of ['bad.bin', 'too-large.txt']) await drafts.getByRole('button', { name: '移除 ' + name }).click()
  await expect(drafts.getByRole('listitem')).toHaveCount(1)
  await expect(drafts.getByRole('listitem')).toContainText('说明.txt')
  const admission = page.waitForResponse((response) => response.request().method() === 'POST'
    && new URL(response.url()).pathname === '/api/primary/messages')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  const accepted = await admission
  expect(accepted.ok()).toBe(true)
  expect(accepted.request().postDataJSON()).toMatchObject({ text: draft, attachmentIds: [expect.any(String)] })
  await expect(composer).toHaveValue('')
  await expect(page.getByRole('list', { name: '消息' }).getByRole('button', { name: '下载 说明.txt' })).toBeVisible()
})
