import { expect, it } from 'vitest'
import { openingText } from '../src/db/opening-text.ts'

it.each([
  ['请打开 https://vps.host/private?token=secret#cookie', [], false, '好的，我先去看看 vps.host 页面。'],
  ['帮我看看 vps.host 页面', [], false, '好的，我先去看看 vps.host 页面。'],
  ['请打开 https://user:secret@vps.host/private', [], false, '好的，我先帮你处理一下。'],
  ['请打开页面', [], true, '好的，我先在云电脑里帮你打开看看。'],
  ['', ['image'], false, '好的，我先看看你发过来的内容。'],
  ['请看看', ['file'], false, '好的，我先看看你发过来的内容。'],
  ['请查一下公开资料', [], false, '好的，我先帮你查一下。'],
  ['请整理公开网页资料', [], false, '好的，我先帮你整理一下。'],
  ['接入 MCP 服务器', [], false, '好的，我先核对一下连接配置。'],
  ['请设置每周提醒', [], false, '好的，我先看一下你想安排的事项。'],
  ['请翻译这段话', [], false, '好的，我先看一下要翻译的内容。'],
  ['请起草邀请函', [], false, '好的，我先帮你起个草稿。'],
  ['你好！', [], false, '你好，我在。'],
  ['/steer turn-id 1 继续', [], false, '好的，我先确认要调整的事项。'],
  ['x'.repeat(32768), [], false, '好的，我先帮你处理一下。'],
] as const)('uses short opening copy suited to %s', (instruction, attachmentIds, desktop, expected) => {
  const text = openingText({ instruction, attachmentIds, desktop })
  expect(text).toBe(expected)
  expect(text.length).toBeLessThanOrEqual(60)
  expect(text).not.toContain('任务已入队')
})
