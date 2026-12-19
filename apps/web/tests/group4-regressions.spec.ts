import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test as base } from '@playwright/test'
import { createIsolation, startIsolatedServer } from '../../../tools/hachimi-ctl/src/isolated-process.ts'
import { appsGateway } from '../../../tools/hachimi-ctl/tests/support/apps-gateway.ts'
import { appsUpstream, sampleKey } from '../../../tools/hachimi-ctl/tests/support/apps-upstream.ts'
import { composioBrokerFixture } from '../../../tools/hachimi-ctl/tests/support/composio-broker.ts'
import { launchWithPortRetry } from '../../../tools/hachimi-ctl/src/port-retry.ts'
import { issuePairing, navigate, openDot, pairingOps, withIsolatedGateway } from './fixtures/isolated-gateway.ts'
import type { Gateway } from './fixtures/isolated-gateway.ts'

const vaultTest = base.extend<{ gateway: Gateway }>({
  gateway: async ({}, use, info) => {
    await withIsolatedGateway({ vaultEnabled: true }, use, info)
  },
})

const appsTest = base.extend<{
  useManagedBroker: boolean
  managedBroker?: Awaited<ReturnType<typeof composioBrokerFixture>>
  apps: {
    url: string
    createPairing: (body: Parameters<typeof issuePairing>[1]) => ReturnType<typeof issuePairing>
    provider: Awaited<ReturnType<typeof appsUpstream>>
    request: (path: string, method?: string, body?: object) => Promise<Response>
  }
}>({
  useManagedBroker: [false, { option: true }],
  managedBroker: async ({ useManagedBroker }, use) => {
    const broker = useManagedBroker ? await composioBrokerFixture() : undefined
    try { await use(broker) } finally { await broker?.close() }
  },
  apps: async ({ managedBroker }, use) => {
    const isolation = await createIsolation()
    const scenarioPath = join(isolation.root, 'scenario.json')
    let pendingProvider: Awaited<ReturnType<typeof appsUpstream>> | undefined
    let pendingServer: Awaited<ReturnType<typeof startIsolatedServer>> | undefined
    let provider: Awaited<ReturnType<typeof appsUpstream>> | undefined
    let server: Awaited<ReturnType<typeof startIsolatedServer>> | undefined
    try {
      await writeFile(scenarioPath, JSON.stringify({ steps: [], variants: [] }))
      const started = await launchWithPortRetry(async ({ allocatePort, captureOutput }) => {
        const port = await allocatePort()
        const callback = 'http://127.0.0.1:' + port + '/mcp-oauth/callback'
        const nextProvider = await appsUpstream(callback)
        pendingProvider = nextProvider
        const options = await appsGateway(isolation.root, nextProvider.url, callback)
        const nextOps = await pairingOps(port, allocatePort)
        const nextServer = await startIsolatedServer(isolation, 'http://127.0.0.1:9', {
          ...options,
          composioBrokerUrl: managedBroker?.url,
          port,
          ops: nextOps,
          onOutput: captureOutput,
          fakeAgy: { scenarioPath, dumpPath: join(isolation.root, 'dump.json') },
        })
        pendingServer = nextServer
        return { ops: nextOps, provider: nextProvider, server: nextServer }
      }, {
        cleanupAttempt: async () => {
          await pendingServer?.stop()
          pendingServer = undefined
          await pendingProvider?.close()
          pendingProvider = undefined
        },
      })
      const { ops } = started
      provider = started.provider
      server = started.server
      await use({
        url: server.url,
        createPairing: (body) => issuePairing(ops, body),
        provider,
        request: (path, method = 'GET', body) => fetch(server!.url + '/api/' + path, {
          method,
          headers: { authorization: 'Bearer ' + server!.authToken, 'content-type': 'application/json' },
          body: body && JSON.stringify(body),
        }),
      })
    } finally {
      await server?.stop()
      await provider?.close()
      await isolation.cleanup()
    }
  },
})

vaultTest.describe('Vault, Drawer & Pairing regressions (BUG-31, BUG-40, BUG-41, BUG-09b, BUG-34)', () => {
  vaultTest.describe.configure({ timeout: 60_000 })
  vaultTest('BUG-31 & BUG-41: mobile bottom card confirm Delete scrolls inside viewport; rapid consecutive 4-entry deletion keeps Vault dialog open', async ({ page, gateway }, info) => {
    await openDot(page, gateway)
    await navigate(page, '保险库')
    const dialog = page.getByRole('dialog', { name: '保险库', exact: true })
    await expect(dialog).toBeVisible()

    const login = dialog.getByRole('region', { name: '登录凭据（Agent 自动登录）', exact: true })
    for (let i = 1; i <= 4; i++) {
      await login.getByLabel('凭据标签').fill('Vault Entry ' + i)
      await login.getByLabel('用户名').fill('user' + i)
      await login.getByLabel('登录密码', { exact: true }).fill('secret-pass-' + i)
      await login.getByRole('button', { name: '保存登录凭据' }).click()
      await expect(login.getByRole('region', { name: 'Vault Entry ' + i })).toBeVisible()
    }

    // BUG-31: on mobile 390x844, expand the bottom card's confirm Delete and assert boundingBox BEFORE .click()
    const bottomCard = login.getByRole('region', { name: 'Vault Entry 4' })
    await bottomCard.getByRole('button', { name: '删除凭据', exact: true }).scrollIntoViewIfNeeded()
    await bottomCard.getByRole('button', { name: '删除凭据', exact: true }).click()
    const bottomConfirm = bottomCard.getByRole('button', { name: '确认删除凭据', exact: true })
    const bottomCancel = bottomCard.getByRole('button', { name: '取消', exact: true })
    await expect(bottomConfirm).toBeVisible()
    await expect(bottomCancel).toBeVisible()

    if (info.project.use.isMobile) {
      await expect.poll(async () => {
        const cBox = await bottomConfirm.boundingBox()
        const vBox = await dialog.locator('.drawer-content').boundingBox()
        if (!cBox || !vBox) return false
        return cBox.y >= vBox.y && cBox.y + cBox.height <= vBox.y + vBox.height + 1
      }).toBe(true)
    }

    // Cancel works without deleting
    await bottomCancel.click()
    await expect(bottomConfirm).toHaveCount(0)
    await expect(bottomCard).toBeVisible()

    // BUG-41: Desktop cross-boundary pointer drag inside -> backdrop must NOT close dialog
    if (!info.project.use.isMobile) {
      const contentBox = await dialog.locator('.drawer-content').boundingBox()
      if (contentBox) {
        await page.mouse.move(contentBox.x + 40, contentBox.y + 40)
        await page.mouse.down()
        await page.mouse.move(8, 8)
        await page.mouse.up()
        await expect(dialog).toBeVisible()
      }
    }

    // BUG-41: Consecutively delete all 4 cards rapidly; EVERY step must keep the SAME Vault dialog open & next card actionable
    for (let i = 4; i >= 1; i--) {
      const card = login.getByRole('region', { name: 'Vault Entry ' + i })
      await card.getByRole('button', { name: '删除凭据', exact: true }).click()
      await card.getByRole('button', { name: '确认删除凭据', exact: true }).click()
      await expect(card).toHaveCount(0)
      await expect(dialog).toBeVisible()
      if (i > 1) {
        const nextCard = login.getByRole('region', { name: 'Vault Entry ' + (i - 1) })
        await expect(nextCard.getByRole('button', { name: '删除凭据', exact: true })).toBeEnabled()
      }
    }
  })

  vaultTest('BUG-40: Vault inline field validation on POST and PATCH without leaking values', async ({ page, gateway }) => {
    await openDot(page, gateway)
    await navigate(page, '保险库')
    const dialog = page.getByRole('dialog', { name: '保险库', exact: true })
    const login = dialog.getByRole('region', { name: '登录凭据（Agent 自动登录）', exact: true })

    // Create with invalid siteOrigin (javascript:...) -> inline field error + aria-invalid + focus
    await login.getByLabel('凭据标签').fill('Bank Login')
    await login.getByLabel('站点地址（可选）').fill('javascript:alert(1)')
    await login.getByLabel('用户名').fill('alice')
    await login.getByLabel('登录密码', { exact: true }).fill('password-123')
    await login.getByRole('button', { name: '保存登录凭据' }).click()

    const siteInput = login.getByLabel('站点地址（可选）')
    await expect(siteInput).toHaveAttribute('aria-invalid', 'true')
    await expect(siteInput).toBeFocused()
    await expect(login.getByRole('alert')).toContainText('站点地址无效')

    // Fix siteOrigin, submit invalid totpSeed -> inline error on totpSeed
    await siteInput.fill('https://bank.example.com')
    await login.getByLabel('TOTP 种子（可选）').fill('INVALID-0')
    await login.getByRole('button', { name: '保存登录凭据' }).click()
    const totpInput = login.getByLabel('TOTP 种子（可选）')
    await expect(totpInput).toHaveAttribute('aria-invalid', 'true')
    await expect(totpInput).toBeFocused()
    await expect(login.getByRole('alert')).toContainText('TOTP 种子无效')

    // Save valid login entry
    await totpInput.fill('JBSWY3DPEHPK3PXP')
    await login.getByRole('button', { name: '保存登录凭据' }).click()
    const card = login.getByRole('region', { name: 'Bank Login' })
    await expect(card).toBeVisible()

    // Edit (PATCH): invalid siteOrigin fails inline, valid edit with empty password + clearTotp works
    await card.getByRole('button', { name: '编辑 / 轮换' }).click()
    const editOrigin = card.getByLabel('站点地址（可选）')
    await editOrigin.fill('ftp://bad.example.com')
    await card.getByRole('button', { name: '保存凭据变更' }).click()
    await expect(editOrigin).toHaveAttribute('aria-invalid', 'true')
    await expect(editOrigin).toBeFocused()

    await editOrigin.fill('https://bank.example.com')
    await card.getByLabel('移除现有 TOTP 种子').check()
    await card.getByRole('button', { name: '保存凭据变更' }).click()
    await expect(card.getByText(/未设置 TOTP/u)).toBeVisible()
    await expect(card.getByText(/凭据 v2/u)).toBeVisible()
  })

  vaultTest('BUG-09b: delayed Vault DELETE survives drawer close with zero ERR_ABORTED and refreshed list on reopen', async ({ page, gateway }) => {
    await openDot(page, gateway)
    await navigate(page, '保险库')
    const dialog = page.getByRole('dialog', { name: '保险库', exact: true })
    const login = dialog.getByRole('region', { name: '登录凭据（Agent 自动登录）', exact: true })

    await login.getByLabel('凭据标签').fill('Abort Test Entry')
    await login.getByLabel('用户名').fill('alice')
    await login.getByLabel('登录密码', { exact: true }).fill('password-123')
    await login.getByRole('button', { name: '保存登录凭据' }).click()
    const card = login.getByRole('region', { name: 'Abort Test Entry' })
    await expect(card).toBeVisible()

    const abortedWrites: string[] = []
    page.on('requestfailed', (request) => {
      if (['DELETE', 'PATCH', 'POST'].includes(request.method()) && request.failure()?.errorText === 'net::ERR_ABORTED') {
        abortedWrites.push(request.method() + ' ' + new URL(request.url()).pathname)
      }
    })

    const deleteStarted = Promise.withResolvers<void>()
    const releaseDelete = Promise.withResolvers<void>()
    await page.route((url) => url.pathname.startsWith('/api/vault/entries/'), async (route) => {
      if (route.request().method() === 'DELETE') {
        deleteStarted.resolve()
        await releaseDelete.promise
      }
      await route.continue()
    })

    await card.getByRole('button', { name: '删除凭据', exact: true }).click()
    await card.getByRole('button', { name: '确认删除凭据', exact: true }).click()
    await deleteStarted.promise

    // Close Vault drawer BEFORE DELETE finishes
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(dialog).toHaveCount(0)

    // Reopen Vault while DELETE is still in flight -> catches stale initial read, then DELETE resolves
    await navigate(page, '保险库')
    await expect(dialog).toBeVisible()
    releaseDelete.resolve()

    await expect(login.getByRole('region', { name: 'Abort Test Entry' })).toHaveCount(0)
    expect(abortedWrites).toEqual([])
  })

  vaultTest('BUG-34 & BUG-10 & BUG-26: English Paired Devices, Source Awareness + Expected Focus i18n, and Routine two-step delete', async ({ page, gateway }) => {
    await openDot(page, gateway)

    // Seed routine for BUG-26
    const schedule = { expression: '31 8 * * *', timeZone: 'Asia/Shanghai' }
    expect((await gateway.request('routines', { method: 'POST', body: { ...schedule, name: 'Daily Check', prompt: 'verify' } })).status).toBe(201)

    // Mock /api/devices, /api/ambient, /api/heartbeat to verify exact locale-driven behavior
    const now = Date.now()
    await page.route((url) => url.pathname === '/api/devices', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          devices: [
            { id: 'd1', name: '当前设备', role: 'owner', createdAtMs: now, lastSeenAtMs: now, current: true },
            { id: 'd2', name: '当前设备', role: 'device', createdAtMs: now, lastSeenAtMs: now, current: false },
            { id: 'd3', name: 'Mac 桌面端', role: 'device', createdAtMs: now, lastSeenAtMs: now, current: false },
            { id: 'd4', name: 'My Custom iPhone', role: 'device', createdAtMs: now, lastSeenAtMs: now, current: false },
          ],
        }),
      })
    })
    await page.route((url) => url.pathname === '/api/ambient', async (route) => {
      const lang = route.request().headers()['accept-language'] ?? 'zh-CN'
      const isEn = lang.startsWith('en')
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          activeHours: isEn ? 'All day' : '全天',
          grants: [{
            id: '11111111-1111-4111-8111-111111111111',
            connectorKind: 'composio',
            accountId: '22222222-2222-4222-8222-222222222222',
            label: 'Work Gmail',
            grantedReadTools: ['GMAIL_FETCH_EMAILS'],
            scopeHint: isEn ? 'Gmail reads starred sent emails only.' : 'Gmail 仅读取已加星标的已发送邮件。',
            grantGeneration: 1,
            intervalMs: 900_000,
            enabled: true,
            lastSyncAtMs: null,
            lastStatus: 'ready',
            canRestrict: false,
            upgradeAvailable: {
              scope: 'gmail_inbox_sent_v3',
              scopeHint: isEn ? 'Gmail inbox and sent emails, excluding spam and trash.' : 'Gmail 收件箱和已发送邮件，排除垃圾邮件和已删除邮件。',
            },
          }],
          watches: [],
        }),
      })
    })
    await page.route((url) => url.pathname === '/api/heartbeat', async (route) => {
      const lang = route.request().headers()['accept-language'] ?? 'zh-CN'
      const isEn = lang.startsWith('en')
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'circuit_broken',
          userEnabled: true,
          pauseReason: isEn ? 'Executor rate limited' : '执行器限流',
          activeHours: { startMinute: 0, endMinute: 0, timeZone: 'UTC' },
          intervalMs: 1_800_000,
          dailyLimit: 24,
          callsToday: 1,
          errorLimit: 3,
          errors: 3,
          lastCheck: 'paused',
          lastCheckAtMs: now,
          activeTasksSummary: ['Check CI'],
        }),
      })
    })

    // BUG-26: Routine delete requires inline Cancel / Confirm Delete
    await navigate(page, '自动化')
    const autoDialog = page.getByRole('dialog', { name: '自动化', exact: true })
    const routineItem = autoDialog.getByRole('list', { name: '自动化列表' }).locator(':scope > li').filter({ has: page.getByRole('heading', { name: 'Daily Check', exact: true }) })
    let deleteRequests = 0
    page.on('request', (req) => {
      if (req.method() === 'DELETE' && new URL(req.url()).pathname.startsWith('/api/routines/')) deleteRequests++
    })

    await routineItem.getByRole('button', { name: '删除', exact: true }).click()
    await expect(routineItem.getByText('删除后将停止后续定时计划并移除该例程。')).toBeVisible()
    expect(deleteRequests).toBe(0)
    await routineItem.getByRole('button', { name: '取消', exact: true }).click()
    await expect(routineItem.getByRole('button', { name: '确认删除', exact: true })).toHaveCount(0)
    expect(deleteRequests).toBe(0)

    await routineItem.getByRole('button', { name: '删除', exact: true }).click()
    await routineItem.getByRole('button', { name: '确认删除', exact: true }).click()
    await expect(routineItem).toHaveCount(0)
    expect(deleteRequests).toBe(1)

    // Switch language to English while in Settings -> General
    await autoDialog.getByRole('navigation', { name: '管理分类' }).getByRole('button', { name: '通用', exact: true }).click()
    const generalDialog = page.getByRole('dialog', { name: '通用', exact: true })
    await generalDialog.getByRole('combobox', { name: '语言', exact: true }).selectOption('en')

    // BUG-34: Verify Paired Devices in English
    const enGeneral = page.getByRole('dialog', { name: 'General', exact: true })
    const devicesList = enGeneral.getByRole('heading', { name: 'Paired Devices' }).locator('..').getByRole('list')
    const rows = devicesList.locator(':scope > li')
    await expect(rows.nth(0)).toContainText('This Device')
    await expect(rows.nth(0).locator('.settings-badge')).toHaveCount(0)
    await expect(rows.nth(0).getByRole('button', { name: 'Revoke This Device', exact: true })).toBeVisible()
    await expect(rows.nth(1)).toContainText('当前设备')
    await expect(rows.nth(1)).not.toContainText('This Device')
    await expect(rows.nth(2)).toContainText('Mac Desktop')
    await expect(rows.nth(3)).toContainText('My Custom iPhone')

    // BUG-10: Verify Automation hides Heartbeat, Apps hosts inline Source Awareness on app cards, and Memory hosts Expected Focus in English
    await enGeneral.getByRole('navigation', { name: 'Settings categories' }).getByRole('button', { name: 'Automation', exact: true }).click()
    const enAuto = page.getByRole('dialog', { name: 'Automation', exact: true })
    await expect(enAuto.getByRole('heading', { name: 'Heartbeat Check' })).toHaveCount(0)
    await expect(enAuto.getByRole('region', { name: 'Source Awareness' })).toHaveCount(0)

    await enAuto.getByRole('navigation', { name: 'Settings categories' }).getByRole('button', { name: 'Apps', exact: true }).click()
    const enApps = page.getByRole('dialog', { name: 'Apps', exact: true })
    await expect(enApps.getByRole('button', { name: 'Source Awareness', exact: true })).toHaveCount(0)
    const accountsSection = enApps.getByRole('region', { name: 'Connected Accounts', exact: true })
    const workGmailCard = accountsSection.getByRole('region', { name: 'Work Gmail', exact: true })
    const expandCard = workGmailCard.getByRole('button', { name: /Work Gmail/u })
    await expect(expandCard).toHaveAttribute('aria-expanded', 'false')
    await expect(workGmailCard).not.toContainText('Source Awareness')
    await expandCard.click()
    await expect(expandCard).toHaveAttribute('aria-expanded', 'true')
    const awarenessGroup = workGmailCard.getByRole('group', { name: 'Source Awareness' })
    await expect(awarenessGroup).toContainText('Active hours All day · Prioritizes active chats')
    await expect(awarenessGroup).toContainText('Gmail reads starred sent emails only.')
    await expect(awarenessGroup).toContainText('Gmail inbox and sent emails, excluding spam and trash.')

    // Assert zero Chinese characters in static English Source Awareness labels/hints
    const accountsText = await accountsSection.innerText()
    expect(/[\u4e00-\u9fff]/u.test(accountsText)).toBe(false)

    await enApps.getByRole('navigation', { name: 'Settings categories' }).getByRole('button', { name: 'Memory', exact: true }).click()
    const enMemory = page.getByRole('dialog', { name: 'Memory', exact: true })
    await enMemory.getByRole('button', { name: 'Expected Focus', exact: true }).click()
    const expectedFocus = enMemory.getByRole('region', { name: 'Expected Focus' })
    await expect(expectedFocus).toContainText('No expected focus items yet.')
    expect(/[\u4e00-\u9fff]/u.test(await expectedFocus.innerText())).toBe(false)
  })
})

appsTest.describe('Composio Managed regressions (BUG-05, BUG-28, BUG-12, BUG-13, BUG-37)', () => {
  appsTest.describe.configure({ timeout: 60_000 })
  appsTest.use({ useManagedBroker: true })

  appsTest('BUG-13, BUG-05, BUG-28, BUG-12, BUG-37: loading mutex, multi-app OAuth fallback, reopen persistence, draft removal, and 502 fault injection', async ({ page, apps, managedBroker }) => {
    const broker = managedBroker!

    // Stub window.open to return null (simulate blocked popup) so manual Authorize in Browser fallback triggers cleanly
    await page.addInitScript(() => {
      window.open = () => null
    })

    await openDot(page, apps)
    await navigate(page, '应用')
    const panel = page.getByRole('dialog', { name: '应用', exact: true })
    const catalog = panel.getByRole('list', { name: '应用目录' })
    await expect(catalog.getByRole('heading')).toHaveCount(7)

    // BUG-13: Delay connect on GitHub; only GitHub shows 连接中… + aria-busy="true", other buttons disabled without 连接中…
    const connectStarted = Promise.withResolvers<void>()
    const releaseConnect = Promise.withResolvers<void>()
    await page.route((url) => /\/api\/apps\/composio\/accounts\/[^/]+\/connect$/u.test(url.pathname), async (route) => {
      connectStarted.resolve()
      await releaseConnect.promise
      await route.continue()
    }, { times: 1 })

    const githubCard = catalog.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'GitHub', exact: true }) })
    const slackCard = catalog.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Slack', exact: true }) })
    await githubCard.getByRole('button', { name: '连接', exact: true }).click()
    await connectStarted.promise

    await expect(githubCard.getByRole('button', { name: '连接中…' })).toHaveAttribute('aria-busy', 'true')
    await expect(githubCard.getByRole('button', { name: '连接中…' })).toBeDisabled()
    await expect(slackCard.getByRole('button', { name: '连接', exact: true })).toBeDisabled()
    await expect(slackCard.getByRole('button', { name: '连接中…' })).toHaveCount(0)

    releaseConnect.resolve()

    // BUG-05: GitHub blocked popup shows 在浏览器授权 on GitHub catalog card (not duplicated on account card)
    await expect(githubCard.getByRole('button', { name: '在浏览器授权', exact: true })).toBeVisible()
    const accountsSection = panel.getByRole('region', { name: '应用账号' })
    const githubAccountCard = accountsSection.getByRole('region', { name: 'GitHub' })
    await expect(githubAccountCard.getByRole('button', { name: '在浏览器授权', exact: true })).toHaveCount(0)

    // Connect Slack too -> Slack ALSO gets 在浏览器授权 WITHOUT wiping GitHub's link!
    await slackCard.getByRole('button', { name: '连接', exact: true }).click()
    await expect(slackCard.getByRole('button', { name: '在浏览器授权', exact: true })).toBeVisible()
    await expect(githubCard.getByRole('button', { name: '在浏览器授权', exact: true })).toBeVisible()

    // Filter catalog to Slack -> GitHub is hidden in catalog, so GitHub's 在浏览器授权 automatically appears on GitHub account card!
    const search = panel.getByRole('searchbox', { name: '搜索应用' })
    await search.fill('Slack')
    await expect(catalog.getByRole('heading')).toHaveText(['Slack'])
    await expect(githubAccountCard.getByRole('button', { name: '在浏览器授权', exact: true })).toBeVisible()
    await search.fill('')
    await expect(catalog.getByRole('heading')).toHaveCount(7)

    // BUG-28: Close and reopen Settings while delaying /api/apps/composio -> cached links visible & disabled during revalidation, then enabled
    const revalStarted = Promise.withResolvers<void>()
    const releaseReval = Promise.withResolvers<void>()
    await page.route((url) => url.pathname === '/api/apps/composio', async (route) => {
      revalStarted.resolve()
      await releaseReval.promise
      await route.continue()
    }, { times: 1 })

    await panel.getByRole('button', { name: '关闭', exact: true }).click()
    await navigate(page, '应用')
    await revalStarted.promise
    await expect(githubCard.getByRole('button', { name: '在浏览器授权', exact: true })).toBeDisabled()
    await expect(slackCard.getByRole('button', { name: '在浏览器授权', exact: true })).toBeDisabled()
    releaseReval.resolve()
    await expect(githubCard.getByRole('button', { name: '在浏览器授权', exact: true })).toBeEnabled()

    // BUG-12: Remove Slack draft account -> removes card and its catalog Authorize button
    const slackAccountCard = accountsSection.getByRole('region', { name: 'Slack' })
    await slackAccountCard.getByRole('button', { name: '移除', exact: true }).click()
    await expect(slackAccountCard).toHaveCount(0)
    await expect(slackCard.getByRole('button', { name: '在浏览器授权', exact: true })).toHaveCount(0)
    await expect(githubCard.getByRole('button', { name: '在浏览器授权', exact: true })).toBeVisible()

    // Complete GitHub OAuth via backend callback and refresh -> ready account auto-prunes its 在浏览器授权 button!
    const accountsRes = await (await apps.request('apps/composio')).json() as { accounts: Array<{ id: string; toolkit: string }> }
    const ghId = accountsRes.accounts.find((a) => a.toolkit === 'github')!.id
    const started = await (await apps.request('apps/composio/accounts/' + ghId + '/connect', 'POST')).json() as { authorizeUrl: string }
    const callbackRes = await apps.request('apps/oauth/complete', 'POST', { callbackUrl: broker.callback(started.authorizeUrl).href })
    expect(callbackRes.status).toBe(200)
    await panel.getByRole('button', { name: '刷新', exact: true }).click()
    await expect(githubAccountCard.getByText('已连接', { exact: true })).toBeVisible()
    await expect(githubCard.getByRole('button', { name: '在浏览器授权', exact: true })).toHaveCount(0)

    // BUG-37: 502 fault injection on /api/apps/composio/toolkits clears old catalog & Retry button recovers
    await page.route((url) => url.pathname === '/api/apps/composio/toolkits' && url.searchParams.get('q') === 'Slack', async (route) => {
      await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'apps_composio_broker_failed' }) })
    }, { times: 1 })
    await search.fill('Slack')
    await expect(panel.getByRole('alert')).toContainText('Composio 服务暂不可用')
    await expect(catalog.getByRole('heading')).toHaveCount(0)
    await panel.getByRole('button', { name: '重试搜索', exact: true }).click()
    await expect(catalog.getByRole('heading')).toHaveText(['Slack'])

    // Clear search back to '' -> cached 7 cards immediately instead of stale ['Slack']
    await search.fill('')
    await expect(catalog.getByRole('heading')).toHaveCount(7)

    // BUG-37: 502 fault injection on /api/apps/composio?refresh=1 shows alert error
    await page.route((url) => url.pathname === '/api/apps/composio' && url.searchParams.get('refresh') === '1', async (route) => {
      await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'apps_composio_upstream_failed' }) })
    }, { times: 1 })
    await panel.getByRole('button', { name: '刷新', exact: true }).click()
    await expect(panel.getByRole('alert')).toContainText('Composio 请求失败')
  })
})

appsTest.describe('Composio Custom-Key regressions (BUG-28, BUG-12)', () => {
  appsTest.describe.configure({ timeout: 60_000 })
  appsTest('custom-key AppOAuth persists authorization & callback form across reopen and supports draft removal', async ({ page, apps }) => {
    await openDot(page, apps)
    await navigate(page, '应用')
    const panel = page.getByRole('dialog', { name: '应用', exact: true })
    await panel.getByText('高级：使用自定义 Composio 密钥').click()
    await panel.getByLabel('Composio 项目密钥').fill(sampleKey)
    await panel.getByRole('button', { name: '保存密钥' }).click()
    await expect(panel.getByText('项目密钥已保存')).toBeVisible()

    await panel.getByLabel('工具包标识').fill('github')
    await panel.getByLabel('账号标签').fill('Custom GitHub')
    await panel.getByRole('button', { name: '添加账号' }).click()
    const accountCard = panel.getByRole('region', { name: 'Custom GitHub' })
    await expect(accountCard).toBeVisible()

    // Start OAuth in custom-key mode
    await accountCard.getByRole('button', { name: '启动 OAuth', exact: true }).click()
    await expect(accountCard.getByRole('button', { name: '在浏览器授权', exact: true })).toBeVisible()
    await expect(accountCard.getByLabel('粘贴 OAuth 回调 URL')).toBeVisible()

    // Close and reopen Settings -> custom-key AppOAuth link & callback form persist!
    await panel.getByRole('button', { name: '关闭', exact: true }).click()
    await navigate(page, '应用')
    await expect(accountCard.getByRole('button', { name: '在浏览器授权', exact: true })).toBeVisible()
    await expect(accountCard.getByLabel('粘贴 OAuth 回调 URL')).toBeVisible()

    // BUG-12: Also verify Remove button on custom-key draft account
    await accountCard.getByRole('button', { name: '移除', exact: true }).click()
    await expect(accountCard).toHaveCount(0)
  })
})
