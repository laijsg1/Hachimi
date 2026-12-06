import { expect } from '@playwright/test'
import { agyUsageResponseSchema, deviceListResponseSchema } from '@hachimi/protocol'
import { acceptConsent, expectPairingOnly, navigate, openDot, pairInSettings, test, waitForConnected } from './fixtures/isolated-gateway.ts'

test.use({ agyAuthState: 'signed_in', timezoneId: 'Asia/Shanghai' })
test.describe.configure({ timeout: 60_000 })

test('普通设备一次配对，重启后仍连接，可查看套餐用量并刷新重试', async ({ page, gateway }, info) => {
  const invitation = await gateway.createPairing({ label: '套餐用量测试' })
  await page.goto('/')
  await acceptConsent(page)
  await page.getByRole('button', { name: '配对连接', exact: true }).click()
  const settings = page.getByRole('dialog', { name: '通用', exact: true })
  const accountTab = page.getByRole('navigation').getByRole('button', { name: '账号', exact: true })
  const card = page.getByRole('dialog', { name: '账号', exact: true }).getByRole('region', { name: '套餐用量' })
  await expect(settings.getByRole('region', { name: '套餐用量' })).toHaveCount(0)
  await expect(settings.getByText('一次配对，长期使用。配对码默认仅可兑换一次，用于绑定此设备。')).toBeVisible()
  const initialRequest = Promise.withResolvers<void>()
  const backgroundRequest = Promise.withResolvers<void>()
  const reopenedRequest = Promise.withResolvers<void>()
  let failRefresh = true
  let holdReopen = false
  let latest: ReturnType<typeof agyUsageResponseSchema.parse> | undefined
  const usageUrl = (url: URL) => url.pathname === '/api/agy/usage'
  await page.route(usageUrl, async (route) => {
    if (!new URL(route.request().url()).searchParams.has('refresh')) {
      await initialRequest.promise
      if (holdReopen) await reopenedRequest.promise
      if (latest) await route.fulfill({ json: latest })
      else await route.continue()
      return
    }
    if (failRefresh) {
      failRefresh = false
      await backgroundRequest.promise
      await route.fulfill({ status: 503, json: { error: 'executor_unavailable' } })
      return
    }
    const response = await route.fetch()
    if (!response.ok()) {
      await route.fulfill({ response })
      return
    }
    latest = agyUsageResponseSchema.parse(await response.json())
    latest.groups[0]!.buckets[0]!.remainingFraction = 0.73
    await route.fulfill({ response, json: latest })
  })

  try {
    const { deviceId, role } = await pairInSettings(page, invitation.pairing)
    expect(role).toBe('device')
    await settings.getByRole('combobox', { name: '主题' }).selectOption('light')
    await expect(settings.getByRole('region', { name: 'Antigravity 登录' })).toHaveCount(0)
    await accountTab.click()
    await expect(card.getByRole('status')).toHaveText('正在读取套餐用量…')
    await expect(card.getByRole('button', { name: '刷新' })).toBeDisabled()
    const firstReply = page.waitForResponse((response) => usageUrl(new URL(response.url())))
    initialRequest.resolve()
    const first = agyUsageResponseSchema.parse(await (await firstReply).json())
    await expect(card.getByText('Google AI Pro')).toBeVisible()
    await expect(card.getByRole('heading', { name: 'Gemini Models' })).toBeVisible()
    await expect(card.getByText('Gemini 3.1 Pro, Gemini 3 Flash')).toBeVisible()
    await expect(card.getByRole('heading', { name: 'Claude and GPT models' })).toBeVisible()
    await expect(card.getByText('Claude Sonnet 4.6, Claude Opus 4.6, GPT-OSS 120B')).toBeVisible()
    for (const [label, percent] of [['每周剩余', 84], ['5 小时剩余', 20], ['每周剩余', 63], ['5 小时剩余', 0]] as const) {
      const bar = page.getByRole('progressbar', { name: label }).and(page.locator('[aria-valuenow="' + percent + '"]'))
      const bucket = card.locator('.agy-usage-bucket').filter({ has: bar })
      await expect(bucket.getByRole('progressbar', { name: label })).toBeVisible()
      await expect(bucket.getByText(percent + '%', { exact: true })).toBeVisible()
      await expect(bucket).toHaveAttribute('data-level', percent === 0 ? 'empty' : percent <= 20 ? 'low' : 'normal')
    }
    await expect(card.locator('time').first()).toHaveText('2026年12月1日 20:00')
    await card.scrollIntoViewIfNeeded()
    await page.screenshot({ path: info.outputPath('usage-light.png') })

    await expect(card.getByRole('button', { name: '刷新中…' })).toBeDisabled()
    await expect(card.getByRole('status')).toHaveCount(0)
    backgroundRequest.resolve()
    await expect(card.getByRole('button', { name: '重试' })).toBeEnabled()
    await expect(card.getByText('Google AI Pro')).toBeVisible()
    await page.screenshot({ path: info.outputPath('usage-refresh-error.png') })
    const refreshed = page.waitForResponse((response) => usageUrl(new URL(response.url())) && response.url().endsWith('?refresh=1'))
    await card.getByRole('button', { name: '重试' }).click()
    const update = agyUsageResponseSchema.parse(await (await refreshed).json())
    expect(update.fetchedAtMs).toBeGreaterThan(first.fetchedAtMs)
    await expect(card.getByRole('alert')).toHaveCount(0)
    await expect(card.locator('[aria-valuenow="73"]')).toBeVisible()
    holdReopen = true
    await page.getByRole('navigation').getByRole('button', { name: '通用', exact: true }).click()
    await settings.getByRole('combobox', { name: '主题' }).selectOption('dark')
    await accountTab.click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await expect(card.locator('[aria-valuenow="73"]')).toBeVisible()
    await expect(card.getByRole('button', { name: '刷新中…' })).toBeDisabled()
    await card.scrollIntoViewIfNeeded()
    await page.screenshot({ path: info.outputPath('usage-dark.png') })

    reopenedRequest.resolve()
    await expect(card.getByRole('button', { name: '刷新' })).toBeEnabled()
    await page.unroute(usageUrl)
    await gateway.restart()
    await page.reload()
    await waitForConnected(page)
    await navigate(page, '通用')
    await expectPairingOnly(settings)
    await expect(settings.getByText('此设备已长期配对，直到你取消配对或设备授权被撤销。')).toBeVisible()
    await accountTab.click()
    await expect(card.getByText('Google AI Pro')).toBeVisible({ timeout: 12_000 })
    const { devices } = deviceListResponseSchema.parse(await (await gateway.request('devices')).json())
    expect(devices.map(({ id }) => id)).toEqual([deviceId])
    await page.screenshot({ path: info.outputPath('paired-after-restart.png') })
  } finally {
    initialRequest.resolve()
    backgroundRequest.resolve()
    reopenedRequest.resolve()
  }
})

test('隐藏空白、无效、Unix 纪元及满额哨兵重置时间', async ({ page, gateway }, info) => {
  const cases = [
    ['无时间', undefined, 0.75], ['空时间', '', 0.75], ['无效时间', 'invalid', 0.75],
    ['纪元', '1970-01-01T00:00:00Z', 1], ['纪元前', '1969-12-31T23:59:59Z', 0.75],
    ['首日满额', '1970-01-01T12:00:00Z', 1], ['首日非满额', '1970-01-01T12:00:00Z', 0.75],
    ['正常满额', '2026-12-01T12:00:00Z', 1],
  ] as const
  await page.route((url) => url.pathname === '/api/agy/usage', (route) => route.fulfill({
    json: { fetchedAtMs: 1_800_000_000_000, groups: [{ name: 'Extra Models', buckets: cases.map(
      ([name, resetTime, remainingFraction], index) => ({ id: String(index), name, resetTime, remainingFraction }),
    ) }] },
  }))
  await openDot(page, gateway)
  await navigate(page, '账号')
  const card = page.getByRole('region', { name: '套餐用量' })
  await expect(card.getByText('Antigravity 套餐')).toBeVisible()
  for (const [index, [name, , fraction]] of cases.entries()) {
    const bar = page.getByRole('progressbar', { name, exact: true })
    await expect(bar).toHaveAttribute('aria-valuenow', String(fraction * 100))
    await expect(card.locator('.agy-usage-bucket').filter({ has: bar }).locator('time')).toHaveCount(index >= 6 ? 1 : 0)
  }
  await expect(card.getByText('重置于 1970年1月1日 08:00')).toHaveCount(0)
  await card.getByRole('progressbar', { name: '纪元', exact: true }).scrollIntoViewIfNeeded()
  await page.screenshot({ path: info.outputPath('usage-reset-time-boundaries.png') })
})
