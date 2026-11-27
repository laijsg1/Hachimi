import { expect } from '@playwright/test'
import { agyUsageResponseSchema, deviceListResponseSchema } from '@hachimi/protocol'
import { expectPairingOnly, navigate, pairInSettings, test, waitForConnected } from './fixtures/isolated-gateway.ts'

test.use({ agyAuthState: 'signed_in', timezoneId: 'Asia/Shanghai' })

test('普通设备一次配对，重启后仍连接，可查看套餐用量并刷新重试', async ({ page, gateway }, info) => {
  const invitation = await gateway.createPairing({ label: '套餐用量测试' })
  await page.goto('/')
  await page.getByRole('button', { name: '配对连接', exact: true }).click()
  const settings = page.getByRole('dialog', { name: '通用', exact: true })
  const card = settings.getByRole('region', { name: '套餐用量' })
  await expect(card).toHaveCount(0)
  await expect(settings.getByText('一次配对，长期使用。配对码仅可兑换一次，用于绑定此设备。')).toBeVisible()
  const initialRequest = Promise.withResolvers<void>()
  let failRefresh = true
  const usageUrl = (url: URL) => url.pathname === '/api/agy/usage'
  await page.route(usageUrl, async (route) => {
    if (!new URL(route.request().url()).searchParams.has('refresh')) await initialRequest.promise
    else if (failRefresh) {
      failRefresh = false
      await route.fulfill({ status: 503, json: { error: 'executor_unavailable' } })
      return
    }
    await route.continue()
  })

  try {
    const { deviceId, role } = await pairInSettings(page, invitation.pairing)
    expect(role).toBe('device')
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

    await card.getByRole('button', { name: '刷新' }).click()
    await expect(card.getByRole('alert')).toHaveText('无法读取套餐用量，请重试。')
    await expect(card.getByText('Google AI Pro')).toBeVisible()
    await page.screenshot({ path: info.outputPath('usage-refresh-error.png') })
    const refreshed = page.waitForResponse((response) => usageUrl(new URL(response.url())) && response.url().endsWith('?refresh=1'))
    await card.getByRole('button', { name: '重试' }).click()
    const update = agyUsageResponseSchema.parse(await (await refreshed).json())
    expect(update.fetchedAtMs).toBeGreaterThan(first.fetchedAtMs)
    await expect(card.getByRole('alert')).toHaveCount(0)
    await settings.getByRole('combobox', { name: '主题' }).selectOption('dark')
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await card.scrollIntoViewIfNeeded()
    await page.screenshot({ path: info.outputPath('usage-dark.png') })

    await gateway.restart()
    await page.reload()
    await waitForConnected(page)
    await navigate(page, '通用')
    await expectPairingOnly(settings)
    await expect(settings.getByText('此设备已长期配对，直到你取消配对或设备授权被撤销。')).toBeVisible()
    await expect(card.getByText('Google AI Pro')).toBeVisible()
    const { devices } = deviceListResponseSchema.parse(await (await gateway.request('devices')).json())
    expect(devices.map(({ id }) => id)).toEqual([deviceId])
    await page.screenshot({ path: info.outputPath('paired-after-restart.png') })
  } finally {
    initialRequest.resolve()
  }
})

test('用量接口省略套餐和重置时间时，显示默认套餐名与配额名称', async ({ page, gateway }) => {
  await page.route((url) => url.pathname === '/api/agy/usage', (route) => route.fulfill({
    json: {
      fetchedAtMs: 1_800_000_000_000,
      groups: [{
        name: 'Extra Models', buckets: [{ id: 'monthly', name: 'Monthly quota', window: 'monthly', remainingFraction: 0.75 }],
      }],
    },
  }))
  const { pairing } = await gateway.createPairing({ label: '套餐用量测试' })
  await page.goto('/')
  await page.getByRole('button', { name: '配对连接', exact: true }).click()
  await pairInSettings(page, pairing)
  const card = page.getByRole('region', { name: '套餐用量' })
  await expect(card.getByText('Antigravity 套餐')).toBeVisible()
  await expect(card.getByRole('progressbar', { name: 'Monthly quota' })).toHaveAttribute('aria-valuenow', '75')
  await expect(card.getByText('75%', { exact: true })).toBeVisible()
  await expect(card.locator('time')).toHaveCount(0)
})
