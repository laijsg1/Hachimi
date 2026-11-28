import { expect } from '@playwright/test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ambientResponseSchema, composioAccountSchema } from '@hachimi/protocol'
import { naturalMail, publicTopic } from '../../../tools/hachimi-ctl/tests/support/ambient-data.ts'
import { appsUpstream, redirectUri, sampleKey } from '../../../tools/hachimi-ctl/tests/support/apps-upstream.ts'
import { navigate, openDot, test, withIsolatedGateway } from './fixtures/isolated-gateway.ts'

test.describe.configure({ timeout: 45_000 })

test('自动化面板管理感知开关、自动提炼公开课题并取消追踪', async ({ page }, info) => {
  const provider = await appsUpstream()
  const temporary = await mkdtemp(join(tmpdir(), 'hachimi-ambient-browser-'))
  const clock = join(temporary, 'clock')
  const now = Date.now()
  await writeFile(clock, String(now))
  try {
    await withIsolatedGateway({
      scenario: 'ambient-automation',
      memoryInference: true,
      appsProvider: { url: provider.url, callback: redirectUri, ambientClock: clock },
    }, async (gateway) => {
      const state = async () => ambientResponseSchema.parse(await (await gateway.request('ambient')).json())
      await openDot(page, gateway)
      await navigate(page, '自动化')
      const dialog = page.getByRole('dialog', { name: '自动化' })
      const sources = dialog.getByRole('region', { name: '数据源感知' })
      const radar = dialog.getByRole('region', { name: '关注雷达' })
      expect((await gateway.request('apps/composio/key', { method: 'POST', body: { key: sampleKey } })).status).toBe(204)
      const create = await gateway.request('apps/composio/accounts', { method: 'POST', body: { label: '研究邮件', toolkit: 'gmail' } })
      expect(create.status).toBe(201)
      const { id } = composioAccountSchema.parse(await create.json())
      expect((await gateway.request('apps/composio/accounts/' + id + '/connect', { method: 'POST' })).ok).toBe(true)
      expect((await gateway.request('apps/oauth/complete', { method: 'POST', body: { callbackUrl: provider.composioCallback().href } })).ok).toBe(true)
      const invite = sources.getByRole('button', { name: '批准只读感知' })
      await expect(invite).toBeVisible()
      await expect(sources).toContainText('Gmail 已发送邮件')
      await page.screenshot({ path: info.outputPath('ambient-invitation.png') })
      await invite.click()
      const toggle = sources.getByRole('switch', { name: '研究邮件 数据源感知' })
      await expect(toggle).toBeChecked()
      await toggle.click()
      await expect(toggle).not.toBeChecked()
      expect((await state()).grants[0]?.lastStatus).toBe('paused')
      provider.ambient.messages = naturalMail(now + 1000).slice(0, 2)
      await writeFile(clock, String(now + 3000))
      await toggle.click()
      await expect(toggle).toBeChecked()

      const watch = radar.getByRole('listitem')
      await expect(watch).toContainText('传感器校准进展', { timeout: 15_000 })
      await expect(watch).toContainText('关注中')
      await expect(watch.getByRole('button', { name: '批准公开查询' })).toHaveCount(0)
      expect((await state()).watches[0]).toMatchObject({ approvalStatus: 'approved', publicSearchQuery: publicTopic })
      await watch.scrollIntoViewIfNeeded()
      await page.screenshot({ path: info.outputPath('ambient-watch-active.png') })
      await watch.getByRole('button', { name: '取消追踪' }).click()
      await expect(radar).toContainText('暂无关注项目。')
      expect((await state()).watches).toEqual([])
      await radar.scrollIntoViewIfNeeded()
      await page.screenshot({ path: info.outputPath('ambient-dismissed.png') })
    }, info)
  } finally {
    await provider.close()
    await rm(temporary, { recursive: true, force: true })
  }
})
