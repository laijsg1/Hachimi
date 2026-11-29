import { expect, it } from 'vitest'
import { openingText } from '../src/db/opening-text.ts'

it.each([
  ['请打开 https://vps.host/private?token=secret#cookie', [], false],
  ['请打开页面', [], true],
  ['', ['image'], false],
  ['请查一下公开资料', [], false],
  ['你好！', [], false],
  ['/steer turn-id 1 继续', [], false],
  ['x'.repeat(32768), [], false],
] as const)('returns neutral opening copy for %s', (instruction, attachmentIds, desktop) => {
  const text = openingText({ instruction, attachmentIds, desktop })
  expect(text).toBe('好的，我来处理一下。')
  expect(text.length).toBeLessThanOrEqual(60)
  expect(text).not.toContain('任务已入队')
})
