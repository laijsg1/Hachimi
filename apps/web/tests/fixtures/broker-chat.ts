import { expect } from '@playwright/test'
import type { Page } from '@playwright/test'

export function brokerCall(name: string, expected: string, args: object = {}, server = 'hachimi') {
  return { type: 'mcp_call', server, name, expect: expected, arguments: args }
}

export function assistantBubble(page: Page) {
  return page.getByRole('list', { name: '消息' }).locator('article[data-variant="assistant"]:not([data-kind="receipt"]) .thread-bubble')
}

export async function sendChat(page: Page, text: string) {
  await page.getByRole('textbox', { name: '任务' }).fill(text)
  await page.getByRole('button', { name: '发送', exact: true }).click()
}

export async function resolveBrokerApproval(page: Page, name: '允许执行' | '拒绝') {
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.request().method() === 'POST'
      && /^\/api\/permissions\/[^/]+\/resolve$/u.test(new URL(candidate.url()).pathname)),
    page.getByRole('group', { name: '操作确认' }).getByRole('button', { name, exact: true }).click(),
  ])
  expect(response.status()).toBe(200)
  expect(response.request().postDataJSON()).toEqual({ outcome: 'selected', optionId: name === '允许执行' ? 'allow_once' : 'reject_once' })
}
