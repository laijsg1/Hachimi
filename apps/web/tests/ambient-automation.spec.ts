import { expect } from '@playwright/test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ambientResponseSchema, composioAccountSchema, primaryBootstrapSchema } from '@hachimi/protocol'
import { naturalMail, publicTopic } from '../../../tools/hachimi-ctl/tests/support/ambient-data.ts'
import { appsUpstream, redirectUri, sampleKey } from '../../../tools/hachimi-ctl/tests/support/apps-upstream.ts'
import { seedPendingNews } from '../../../tools/hachimi-ctl/tests/support/ambient-news-seed.ts'
import { seedThreadHistory } from '../../../tools/hachimi-ctl/tests/support/seed-thread-history.ts'
import { navigate, openDot, test, waitForConnected, withIsolatedGateway } from './fixtures/isolated-gateway.ts'

test.describe.configure({ timeout: 45_000 })

test('应用面板管理数据源感知开关，记忆面板管理预期关注并取消追踪', async ({ page }, info) => {
  const provider = await appsUpstream()
  const temporary = await mkdtemp(join(tmpdir(), 'hachimi-ambient-browser-'))
  const clock = join(temporary, 'clock')
  const now = Date.now()
  await writeFile(clock, String(now))
  try {
    await withIsolatedGateway({
      scenario: 'ambient-automation',
      appsProvider: { url: provider.url, callback: redirectUri, ambientClock: clock },
    }, async (gateway) => {
      const state = async () => ambientResponseSchema.parse(await (await gateway.request('ambient')).json())
      await openDot(page, gateway)
      await navigate(page, '应用')
      const appsDialog = page.getByRole('dialog', { name: '应用', exact: true })
      await expect(appsDialog.getByRole('button', { name: '数据源感知', exact: true })).toHaveCount(0)
      expect((await gateway.request('apps/composio/key', { method: 'POST', body: { key: sampleKey } })).status).toBe(204)
      const create = await gateway.request('apps/composio/accounts', { method: 'POST', body: { label: '研究邮件', toolkit: 'gmail' } })
      expect(create.status).toBe(201)
      const { id } = composioAccountSchema.parse(await create.json())
      expect((await gateway.request('apps/composio/accounts/' + id + '/connect', { method: 'POST' })).ok).toBe(true)
      expect((await gateway.request('apps/oauth/complete', { method: 'POST', body: { callbackUrl: provider.composioCallback().href } })).ok).toBe(true)
      const accountCard = appsDialog.getByRole('region', { name: '研究邮件', exact: true })
      const expandCard = accountCard.getByRole('button', { name: /研究邮件/u })
      await expect(expandCard).toHaveAttribute('aria-expanded', 'false')
      await expect(accountCard).not.toContainText('数据源感知')
      await page.screenshot({ path: info.outputPath('ambient-collapsed.png') })
      await expandCard.click()
      await expect(expandCard).toHaveAttribute('aria-expanded', 'true')
      const awareness = accountCard.getByRole('group', { name: '数据源感知' })
      const invite = awareness.getByRole('button', { name: '批准只读感知' })
      await expect(invite).toBeVisible()
      await expect(awareness).toContainText('Gmail 收件箱和已发送邮件')
      await page.screenshot({ path: info.outputPath('ambient-invitation.png') })
      await invite.click()
      const toggle = awareness.getByRole('switch', { name: '研究邮件 数据源感知' })
      await expect(toggle).toBeChecked()
      await toggle.click()
      await expect(toggle).not.toBeChecked()
      expect((await state()).grants[0]?.lastStatus).toBe('paused')
      provider.ambient.messages = naturalMail(now + 1000).slice(0, 2)
      await writeFile(clock, String(now + 3000))
      await toggle.click()
      await expect(toggle).toBeChecked()

      await appsDialog.getByRole('navigation', { name: '管理分类' }).getByRole('button', { name: '记忆', exact: true }).click()
      const memoryDialog = page.getByRole('dialog', { name: '记忆', exact: true })
      await memoryDialog.getByRole('button', { name: '预期关注', exact: true }).click()
      const focus = memoryDialog.getByRole('region', { name: '预期关注' })
      const watch = focus.getByRole('listitem')
      await expect(watch).toContainText('传感器校准进展', { timeout: 15_000 })
      await expect(watch).toContainText('关注中')
      await expect(watch.getByRole('button', { name: '批准公开查询' })).toHaveCount(0)
      expect((await state()).watches[0]).toMatchObject({ approvalStatus: 'approved', publicSearchQuery: publicTopic })
      await watch.scrollIntoViewIfNeeded()
      await page.screenshot({ path: info.outputPath('ambient-watch-active.png') })
      await watch.getByRole('button', { name: '取消追踪' }).click()
      await expect(focus).toContainText('暂无预期关注项目。')
      expect((await state()).watches).toEqual([])
      await focus.scrollIntoViewIfNeeded()
      await page.screenshot({ path: info.outputPath('ambient-dismissed.png') })
    }, info)
  } finally {
    await provider.close()
    await rm(temporary, { recursive: true, force: true })
  }
})

test('主对话原子批准、历史折叠、回扫汇总和另一端抢先撤回', async ({ page }, info) => {
  const provider = await appsUpstream()
  const temporary = await mkdtemp(join(tmpdir(), 'hachimi-ambient-invite-'))
  const clock = join(temporary, 'clock')
  const now = Date.now()
  await writeFile(clock, String(now))
  provider.ambient.messages = naturalMail(now - 20_000).slice(0, 2)
  try {
    await withIsolatedGateway({
      scenario: 'ambient-automation', agyAuthState: 'signed_in',
      appsProvider: { url: provider.url, callback: redirectUri, ambientClock: clock },
    }, async (gateway) => {
      const state = async () => ambientResponseSchema.parse(await (await gateway.request('ambient?v=2')).json())
      const connect = async (label: string) => {
        const create = await gateway.request('apps/composio/accounts', { method: 'POST', body: { label, toolkit: 'gmail' } })
        const { id } = composioAccountSchema.parse(await create.json())
        expect((await gateway.request('apps/composio/accounts/' + id + '/connect', { method: 'POST' })).ok).toBe(true)
        expect((await gateway.request('apps/oauth/complete', { method: 'POST', body: { callbackUrl: provider.composioCallback().href } })).ok).toBe(true)
      }
      await openDot(page, gateway)
      await expect(page.getByRole('textbox', { name: '任务', exact: true })).toBeEnabled()
      await expect(page.getByRole('button', { name: '批准只读感知（含历史回扫）' })).toHaveCount(0)
      expect((await gateway.request('apps/composio/key', { method: 'POST', body: { key: sampleKey } })).status).toBe(204)
      await connect('历史研究邮件')
      const card = page.getByRole('region', { name: '历史研究邮件 只读感知邀请' })
      await expect(card).toBeVisible()
      await expect(page.getByText(/已连接「Gmail」/u)).toBeVisible()
      await page.screenshot({ path: info.outputPath('main-ambient-invitation.png') })
      await card.getByRole('button', { name: '批准只读感知（含历史回扫）' }).click()
      await expect(card).toHaveCount(0)
      await expect.poll(async () => (await state()).grants[0]?.backfill?.coveredFromMs).toBe(now - 7 * 86_400_000)
      await writeFile(clock, String(now + 46_000))
      await expect.poll(async () => (await state()).grants[0]?.backfill?.coveredFromMs).toBe(now - 30 * 86_400_000)
      await writeFile(clock, String(now + 92_000))
      await expect.poll(async () => (await state()).grants[0]?.backfill?.status).toBe('completed')
      await expect(page.getByText(/我回扫了「Gmail」，新增 1 个关注主题/u)).toBeVisible()
      await expect(page.getByText(/传感器校准进展 ·/u)).toBeVisible()
      await page.screenshot({ path: info.outputPath('main-ambient-summary.png') })

      await connect('另一台设备的竞争授权')
      const competing = page.getByRole('region', { name: '另一台设备的竞争授权 只读感知邀请' })
      await expect(competing).toBeVisible()
      const grant = (await state()).grants.find(({ label }) => label === '另一台设备的竞争授权')!
      const path = 'ambient/sources/' + grant.id
      await page.route('**/api/' + path, async (route) => {
        expect(route.request().postDataJSON()).toMatchObject({ action: 'approve_restricted', grantGeneration: grant.grantGeneration })
        const other = await gateway.request(path, { method: 'PATCH', body: { action: 'revoke', grantGeneration: grant.grantGeneration } })
        expect(other.status).toBe(204)
        await route.continue()
      }, { times: 1 })
      const conflict = page.waitForResponse((response) => response.url().endsWith('/api/' + path) && response.request().method() === 'PATCH')
      await competing.getByRole('button', { name: '仅感知加星标已发送' }).click()
      expect((await conflict).status()).toBe(409)
      await expect(competing).toHaveCount(0)
      const conflictNotice = page.getByRole('alert').filter({ hasText: '另一台设备的竞争授权' })
      await expect(conflictNotice).toBeVisible()
      await conflictNotice.getByRole('button', { name: '关闭', exact: true }).click()
      await expect(conflictNotice).toHaveCount(0)
      expect((await state()).grants.find(({ id }) => id === grant.id)?.lastStatus).toBe('revoked')

      await connect('暂缓感知')
      const declined = page.getByRole('region', { name: '暂缓感知 只读感知邀请' })
      await expect(declined).toBeVisible()
      const boot = primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
      seedThreadHistory(gateway.database, boot.session.id, '感知历史', 205)
      await page.reload()
      await waitForConnected(page)
      const earlier = page.getByRole('button', { name: '加载更早消息' })
      for (let index = 0; index < 4; index++) {
        const before = page.waitForResponse((response) => new URL(response.url()).searchParams.has('before_seq'))
        await earlier.click()
        await before
      }
      await expect(page.getByText('1 个只读感知邀请 · 回到最新消息处理')).toBeVisible()
      await expect(declined).toHaveCount(0)
      await page.screenshot({ path: info.outputPath('main-ambient-history.png') })
      await page.getByRole('button', { name: '返回最新' }).click()
      await expect(declined).toBeVisible()
      const request = await gateway.request('task-threads', { method: 'POST',
        body: { localId: crypto.randomUUID(), text: '独立对话检查', title: '独立对话检查' } })
      expect(request.ok).toBe(true)
      await page.getByRole('button', { name: '打开子会话 独立对话检查' }).click()
      const child = page.getByRole('region', { name: '子会话', exact: true })
      await expect(child).toBeVisible()
      await expect(child.getByRole('button', { name: '暂不开启' })).toHaveCount(0)
      await child.getByRole('button', { name: '返回主对话', exact: true }).click()
      await connect('第二条待办邀请')
      const inviteCards = page.getByRole('region', { name: /只读感知邀请$/u })
      if (info.project.use.isMobile) {
        await expect(inviteCards).toHaveCount(1)
        const firstLabel = await inviteCards.first().getAttribute('aria-label')
        await expect(inviteCards.first().getByText('1 / 2', { exact: true })).toBeVisible()
        await page.screenshot({ path: info.outputPath('mobile-single-invite-dock.png') })
        // Navigate to the second invite WITHOUT deciding or dismissing the first
        await inviteCards.first().getByRole('button', { name: '下一页', exact: true }).click()
        await expect(inviteCards).toHaveCount(1)
        await expect(inviteCards.first().getByText('2 / 2', { exact: true })).toBeVisible()
        const secondLabel = await inviteCards.first().getAttribute('aria-label')
        expect(secondLabel).not.toBe(firstLabel)
        await inviteCards.first().getByRole('button', { name: '上一页', exact: true }).click()
        await expect(inviteCards.first().getByText('1 / 2', { exact: true })).toBeVisible()
        await inviteCards.first().getByRole('button', { name: '暂不开启' }).click()
        await expect(inviteCards).toHaveCount(1)
        await expect(inviteCards.first().getByText('1 / 2', { exact: true })).toHaveCount(0)
        await inviteCards.first().getByRole('button', { name: '暂不开启' }).click()
        await expect(inviteCards).toHaveCount(0)
      } else {
        await expect(inviteCards).toHaveCount(2)
        await inviteCards.first().getByRole('button', { name: '暂不开启' }).click()
        await expect(inviteCards).toHaveCount(1)
        await inviteCards.first().getByRole('button', { name: '暂不开启' }).click()
        await expect(inviteCards).toHaveCount(0)
      }
      const historic = (await state()).grants.find(({ label }) => label === '历史研究邮件')!
      const publicPlan = seedPendingNews(gateway.database, historic.id, now + 92_000)
      const complete = await state()
      const news = complete.watches.find(({ entityKind }) => entityKind === 'news')!
      const legacy = ambientResponseSchema.parse(await (await gateway.request('ambient')).json())
      expect(legacy.watches.find(({ id }) => id === news.id)).toMatchObject({
        entityKind: 'topic', resolvedPublicQuery: publicPlan.resolvedPublicQuery,
      })
      expect(JSON.stringify(complete)).not.toContain('Private test detail')
      const oldApprove = await gateway.request('ambient/watches/' + news.id, { method: 'POST',
        body: { resolvedPublicQuery: publicPlan.resolvedPublicQuery } })
      expect(oldApprove.status).toBe(204)
      expect((await state()).watches.find(({ id }) => id === news.id)).toMatchObject({ entityKind: 'news', approvalStatus: 'approved' })
      expect(legacy.grants.every((source) => !('backfill' in source) && !('upgradeAvailable' in source))).toBe(true)
    }, info)
  } finally {
    await provider.close()
    await rm(temporary, { recursive: true, force: true })
  }
})
