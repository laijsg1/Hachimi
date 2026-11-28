import { expect } from '@playwright/test'
import { messageSchema, primaryBootstrapSchema, primaryMessageResponseSchema, sessionSchema } from '@hachimi/protocol'
import { openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'

test('引用气泡、取消、发送并在重启后恢复，同时拒绝跨会话引用', async ({ page, gateway }, info) => {
  await openDot(page, gateway)
  const list = page.getByRole('list', { name: '消息' })
  const input = page.getByRole('textbox', { name: '任务' })
  const send = page.getByRole('button', { name: '发送' })
  const sourceText = '请保留这个引用来源'
  const replyText = '我想追问其中的模型'
  await input.fill(sourceText)
  await send.click()
  const source = list.getByRole('article').filter({ has: page.getByText(sourceText, { exact: true }) })
  const quote = source.getByRole('button', { name: '引用', exact: true })
  await expect(source).toBeVisible()
  const showQuote = async () => {
    const bubble = source.locator('.thread-bubble')
    if (info.project.use.hasTouch) {
      await bubble.tap()
      return quote.click()
    }
    await expect(async () => {
      await bubble.hover({ timeout: 1_000 })
      await quote.click({ timeout: 1_000 })
    }).toPass({ timeout: 5_000 })
  }
  await expect(list.getByRole('article').filter({ hasText: '好的，我先' }).getByRole('button', { name: '引用', exact: true })).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('before-quote.png') })
  await showQuote()
  const chip = page.getByLabel('待发送引用')
  await expect(chip).toHaveText(sourceText)
  await page.screenshot({ path: info.outputPath('quote-draft.png') })
  await chip.getByRole('button', { name: '取消引用' }).click()
  await expect(chip).toHaveCount(0)
  await showQuote()
  await input.fill(replyText)
  const posted = page.waitForResponse((response) => response.request().method() === 'POST'
    && new URL(response.url()).pathname === '/api/primary/messages')
  await send.click()
  const response = await posted
  const body = primaryMessageResponseSchema.parse(await response.json())
  const reply = list.getByRole('article').filter({ has: page.getByText(replyText, { exact: true }) })
  await expect(chip).toHaveCount(0)
  await expect(reply.getByLabel('引用的消息')).toHaveText(sourceText)
  expect(body.message.replyTo).toMatchObject({ role: 'user', previewText: sourceText })
  expect(response.request().postDataJSON()).toMatchObject({ replyToMessageId: body.message.replyTo?.id })
  await page.screenshot({ path: info.outputPath('quote-sent.png') })

  const created = await gateway.request('sessions', { method: 'POST', body: { title: '外部会话' } })
  const foreign = sessionSchema.parse(await created.json())
  const foreignMessage = messageSchema.parse(await (await gateway.request('sessions/' + foreign.id + '/messages', {
    method: 'POST', body: { localId: 'other', text: '另一会话的消息' },
  })).json())
  const rejected = await gateway.request('primary/messages', { method: 'POST', body: {
    localId: 'foreign-quote', text: '应被拒绝', replyToMessageId: foreignMessage.id,
  } })
  expect(rejected.status).toBe(409)
  expect(await rejected.json()).toEqual({ error: 'invalid_reply_target' })

  await gateway.restart()
  await page.reload()
  await waitForConnected(page)
  await expect(reply.getByLabel('引用的消息')).toHaveText(sourceText)
  const { tailMessages } = primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
  expect(tailMessages.find(({ id }) => id === body.message.id)?.replyTo).toEqual(body.message.replyTo)
  expect(tailMessages.some(({ localId }) => localId === 'foreign-quote')).toBe(false)
  await page.screenshot({ path: info.outputPath('quote-after-restart.png') })
})
