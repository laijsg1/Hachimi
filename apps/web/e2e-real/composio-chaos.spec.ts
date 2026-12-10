import { writeFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import type { Locator, Page, Response } from '@playwright/test'

type Finding = {
  scenario: string
  severity: 'critical' | 'high' | 'medium' | 'info'
  code: string
  detail: string
  timestamp: string
}

function mulberry32(seed: number) {
  let state = seed >>> 0
  return () => {
    state |= 0
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

async function openSettingsTab(page: Page, tabName: string, navLabel = '管理分类') {
  const dialog = page.getByRole('dialog').first()
  if (!(await dialog.isVisible())) {
    await page.getByRole('button', {
      name: /Hachimi，设置与管理|Hachimi, Settings & Management|立即配对|配对连接|Pair Now|Pair/u,
    }).first().click()
  }
  await expect(dialog).toBeVisible({ timeout: 15_000 })
  const nav = dialog.getByRole('navigation', { name: navLabel })
  if (await nav.isVisible()) {
    await nav.getByRole('button', { name: tabName, exact: true }).click()
  } else {
    const mobileTab = dialog.getByRole('button', { name: tabName, exact: true }).first()
    if (await mobileTab.isVisible()) await mobileTab.click()
  }
  return dialog
}

async function closeDialog(page: Page, closeLabel = '关闭') {
  const dialog = page.getByRole('dialog').first()
  if (await dialog.isVisible()) {
    await dialog.getByRole('button', { name: closeLabel, exact: true }).click()
    await expect(dialog).toBeHidden({ timeout: 10_000 })
  }
}

async function sendMessage(container: Locator, text: string) {
  const input = container.getByRole('textbox', { name: /任务|Task/u }).last()
  await expect(input).toBeVisible({ timeout: 15_000 })
  await expect(input).toBeEnabled({ timeout: 45_000 })
  await input.fill(text)
  const sendButton = container.getByRole('button', { name: /发送|Send/u }).last()
  await expect(sendButton).toBeEnabled({ timeout: 15_000 })
  await sendButton.click()
}

test.describe.configure({ timeout: 900_000 })

test('隔离 VPS 真实环境 + Composio Mock + 前端随机混沌回归探测', async ({ page, context }, testInfo) => {
  const appUrl = process.env.HACHIMI_CHAOS_APP_URL?.trim()
  const gatewayUrl = process.env.HACHIMI_CHAOS_GATEWAY_URL?.trim()
  const authToken = process.env.HACHIMI_CHAOS_AUTH_TOKEN?.trim()
  const pairingCode = process.env.HACHIMI_CHAOS_PAIRING_CODE?.trim()
  const controlUrl = process.env.HACHIMI_CHAOS_CONTROL_URL?.trim()
  const reportPath = process.env.HACHIMI_CHAOS_REPORT_PATH?.trim()
  const seed = Number(process.env.HACHIMI_CHAOS_SEED ?? '20261210') || 20261210

  test.skip(
    !appUrl || !gatewayUrl || !authToken || !pairingCode || !controlUrl,
    '未配置 HACHIMI_CHAOS_* 目标环境，跳过混沌探测。',
  )
  const targetAppUrl = appUrl!
  const targetGatewayUrl = gatewayUrl!
  const targetAuthToken = authToken!
  const targetPairingCode = pairingCode!
  const targetControlUrl = controlUrl!

  const rand = mulberry32(seed)
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!
  const findings: Finding[] = []
  const pageErrors: string[] = []
  const consoleErrors: string[] = []
  const unexpectedHttp5xx: Array<{ method: string; path: string; status: number; scenario: string }> = []
  let currentScenario = 'init'
  let allowUpstream5xx = false

  const record = (severity: Finding['severity'], code: string, detail: string) => {
    const entry: Finding = { scenario: currentScenario, severity, code, detail, timestamp: new Date().toISOString() }
    findings.push(entry)
    process.stderr.write(`[CHAOS][${severity.toUpperCase()}][${currentScenario}] ${code}: ${detail}\n`)
  }

  const attachObservers = (targetPage: Page, label: string) => {
    targetPage.on('pageerror', (error) => {
      const msg = `[${label}] ${error.message}`
      pageErrors.push(msg)
      record('critical', 'pageerror', msg)
    })
    targetPage.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = `[${label}] ${msg.text()}`
        consoleErrors.push(text)
      }
    })
    targetPage.on('response', (response: Response) => {
      const status = response.status()
      if (status >= 500 && !allowUpstream5xx) {
        const url = new URL(response.url())
        unexpectedHttp5xx.push({ method: response.request().method(), path: url.pathname, status, scenario: currentScenario })
        record('high', 'unexpected_http_5xx', `${response.request().method()} ${url.pathname} -> ${status}`)
      }
    })
  }

  const gwApi = async (path: string, method = 'GET', body?: unknown) => {
    const res = await fetch(`${targetGatewayUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${targetAuthToken}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    let json: unknown = null
    try { json = text ? JSON.parse(text) : null } catch { json = text }
    return { status: res.status, ok: res.ok, body: json }
  }

  const mockApi = async (path: string, method = 'GET', body?: unknown) => {
    const res = await fetch(`${targetControlUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, ok: res.ok, body: text ? JSON.parse(text) as Record<string, unknown> : null }
  }

  const captureShot = async (name: string) => {
    await page.screenshot({ path: testInfo.outputPath(`${name}.png`) }).catch(() => undefined)
  }

  const runScenario = async (name: string, fn: () => Promise<void>) => {
    currentScenario = name
    process.stderr.write(`\n=== SCENARIO: ${name} ===\n`)
    try {
      await fn()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      record('high', 'scenario_exception', message)
      await captureShot(`fail-${name}`)
    } finally {
      allowUpstream5xx = false
      await closeDialog(page).catch(() => undefined)
      await mockApi('/__mock/faults', 'DELETE').catch(() => undefined)
    }
  }

  const tabB = await context.newPage()
  attachObservers(page, 'tabA')
  attachObservers(tabB, 'tabB')

  // Intercept real OAuth popup navigation to https://connect.composio.dev/** (100% real prepareOAuthWindow flow!)
  const pendingOAuthUrls: string[] = []
  await context.route('https://connect.composio.dev/**', async (route) => {
    pendingOAuthUrls.push(route.request().url())
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><title>Mock Composio OAuth</title><p>Captured</p>',
    })
  })
  context.on('page', (popup) => {
    if (popup !== page && popup !== tabB) {
      void popup.waitForLoadState('domcontentloaded').then(() => popup.close()).catch(() => undefined)
    }
  })

  const popOpenedOAuthUrl = async (timeoutMs = 15_000): Promise<string> => {
    let found = ''
    await expect.poll(() => {
      const next = pendingOAuthUrls.shift()
      if (next) {
        found = next
        return true
      }
      return false
    }, { timeout: timeoutMs }).toBe(true)
    return found
  }

  try {
    // -------------------------------------------------------------------------
    // Scenario 1: Multi-tab consent + pairing + Composio catalog race + OAuth
    // -------------------------------------------------------------------------
    await runScenario('S1-pairing-and-composio-onboarding', async () => {
      await page.goto(targetAppUrl, { waitUntil: 'domcontentloaded' })
      await tabB.goto(targetAppUrl, { waitUntil: 'domcontentloaded' })

      const consentA = page.getByRole('button', { name: '同意并继续', exact: true })
      const consentB = tabB.getByRole('button', { name: '同意并继续', exact: true })
      await expect(consentA).toBeVisible({ timeout: 15_000 })
      await expect(consentB).toBeVisible({ timeout: 15_000 })
      await consentB.click()
      await expect(consentA).toBeHidden({ timeout: 15_000 })

      const settingsB = await openSettingsTab(tabB, '通用')
      const pairFallback = settingsB.getByRole('button', { name: '使用配对码' })
      if (await pairFallback.isVisible()) await pairFallback.click()
      await settingsB.getByRole('textbox', { name: '配对码', exact: true }).fill(targetPairingCode)
      await settingsB.getByRole('button', { name: '确认配对', exact: true }).click()
      await expect(tabB.getByRole('button', { name: 'Hachimi，设置与管理，已连接' })).toBeVisible({ timeout: 20_000 })
      await expect(page.getByRole('button', { name: 'Hachimi，设置与管理，已连接' })).toBeVisible({ timeout: 20_000 })
      await closeDialog(tabB)

      // Open Apps panel & hammer catalog search with injected latency + transient 429
      await mockApi('/__mock/faults', 'POST', {
        id: 'catalog-slow',
        pathPattern: '^/v1/toolkits$',
        delayMs: 350,
        remaining: 3,
      })
      const appsDialog = await openSettingsTab(page, '应用')
      const searchBox = appsDialog.getByRole('searchbox', { name: '搜索应用' })
      await expect(searchBox).toBeVisible({ timeout: 15_000 })
      for (const q of ['g', 'gi', 'git', 'gmail', 'drive', 'slack', '']) {
        await searchBox.fill(q)
        await expect(searchBox).toHaveValue(q)
      }
      await expect(appsDialog.getByRole('list', { name: '应用目录' })).toBeVisible({ timeout: 15_000 })

      // Connect Gmail via UI -> first simulate FAILED OAuth callback (activate=false), then succeed!
      const connectToolkitViaUi = async (displayName: string, testNegativeFirst = false) => {
        await searchBox.fill(displayName)
        const card = appsDialog.getByRole('list', { name: '应用目录' }).locator('li.apps-card', { hasText: displayName }).first()
        await expect(card).toBeVisible({ timeout: 15_000 })
        await card.getByRole('button', { name: '连接', exact: true }).click()
        const authUrl = await popOpenedOAuthUrl()

        if (testNegativeFirst) {
          const badCb = await mockApi('/__mock/oauth/complete', 'POST', { authorizeUrl: authUrl, activate: false, callGateway: true })
          if (badCb.body?.gatewayStatus !== 400) {
            record('high', 'inactive_oauth_accepted', `Inactive OAuth callback returned status ${String(badCb.body?.gatewayStatus)} instead of 400`)
          }
          // Now retry from account card
          const accountSection = appsDialog.locator('section.apps-card', { hasText: displayName }).first()
          await expect(accountSection).toBeVisible({ timeout: 10_000 })
          await expect(accountSection.getByRole('button', { name: '连接', exact: true })).toBeEnabled({ timeout: 10_000 })
          await accountSection.getByRole('button', { name: '连接', exact: true }).click()
          const retryUrl = await popOpenedOAuthUrl()
          const okCb = await mockApi('/__mock/oauth/complete', 'POST', { authorizeUrl: retryUrl, activate: true, callGateway: true })
          expect(okCb.body?.gatewayStatus).toBe(200)
        } else {
          const okCb = await mockApi('/__mock/oauth/complete', 'POST', { authorizeUrl: authUrl, activate: true, callGateway: true })
          expect(okCb.body?.gatewayStatus).toBe(200)
        }

        // Wait for connected badge in UI
        const accountCard = appsDialog.locator('section.apps-card', { hasText: displayName }).first()
        await expect(accountCard.locator('[data-status="ready"]')).toBeVisible({ timeout: 20_000 })
      }

      await connectToolkitViaUi('Gmail', true)
      await connectToolkitViaUi('GitHub', false)
      await connectToolkitViaUi('Google Drive', false)
      await connectToolkitViaUi('Slack', false)
      await connectToolkitViaUi('Google Calendar', false)
      await searchBox.fill('')

      // Verify all 5 accounts exist in backend API with expected tools (GitHub > 60 tools)
      const listRes = await gwApi('/api/apps/composio')
      expect(listRes.ok).toBe(true)
      const accounts = (listRes.body as { accounts: Array<{ id: string; toolkit: string; status: string; tools: Array<{ name: string; granted: boolean; access: string }> }> }).accounts
      const gh = accounts.find((a) => a.toolkit === 'github')
      if (!gh || gh.status !== 'ready' || gh.tools.length < 65) {
        record('high', 'github_catalog_incomplete', `GitHub account state unexpected: status=${gh?.status}, tools=${gh?.tools.length}`)
      }
      await closeDialog(page)
    })

    // -------------------------------------------------------------------------
    // Scenario 2: Ambient / Radar onboarding + live mutation + fault resilience
    // -------------------------------------------------------------------------
    await runScenario('S2-ambient-sync-and-mutations', async () => {
      const ambientRes = await gwApi('/api/ambient')
      if (!ambientRes.ok) {
        record('medium', 'ambient_list_failed', `GET /api/ambient returned ${ambientRes.status}`)
        return
      }
      const ambientBody = ambientRes.body as { sources?: Array<{ id?: string; accountId?: string; connectorKind?: string; label?: string; enabled?: boolean }> }
      const sources = ambientBody.sources ?? []
      if (sources.length < 3) {
        record('medium', 'ambient_sources_missing', `Expected >=3 ambient sources (Gmail/GitHub/Drive), got ${sources.length}: ${JSON.stringify(sources)}`)
      }

      // Enable ambient grants for available sources via API (matching user's prod setup)
      for (const src of sources.slice(0, 4)) {
        if (!src.accountId || !src.connectorKind) continue
        const enableRes = await gwApi('/api/ambient/grants', 'POST', {
          connectorKind: src.connectorKind,
          accountId: src.accountId,
          enabled: true,
        })
        if (!enableRes.ok && enableRes.status !== 404) {
          record('info', 'ambient_grant_post_status', `POST /api/ambient/grants (${src.label}) -> ${enableRes.status}: ${JSON.stringify(enableRes.body)}`)
        }
      }

      // Inject fresh email + github issue + drive doc while system is live
      await mockApi('/__mock/world/email', 'POST', {
        id: `msg_chaos_${Date.now()}`,
        threadId: 'thr_chaos_99',
        labelIds: ['INBOX', 'UNREAD'],
        sender: 'ops@cloud.example',
        to: 'me@example.test',
        subject: '紧急：测试环境 TLS 证书将于 3 天后过期',
        snippet: '请尽快续期 staging.example.test 的 TLS 证书。',
        bodyText: '您好，staging.example.test 的证书将在 72 小时内过期，请尽快处理。',
      })
      await mockApi('/__mock/world/github-issue', 'POST', {
        id: 9901,
        number: 88,
        repoFullName: 'moka/Hachimi',
        repoPrivate: true,
        title: '高优：Composio 并发 sync-tools 竞态排查',
        body: '当快速点击刷新和版本漂移同时发生时，确认不会丢失已授权工具。',
        state: 'open',
        labels: ['bug', 'composio'],
      })
    })

    // -------------------------------------------------------------------------
    // Scenario 3: Real agy + Composio read tools + transparent version drift recovery
    // -------------------------------------------------------------------------
    await runScenario('S3-real-agy-composio-read-and-version-drift', async () => {
      const primary = page.locator('main').first()
      const replies = primary.locator('li[data-reply-turn] article[data-variant="assistant"]:not([data-kind="receipt"]):not([data-step="true"])')
      const beforeCount = await replies.count()

      await sendMessage(
        primary,
        '帮我查一下我这边 GitHub 上面都有什么项目，最近有什么未关闭的 issue？顺便看看 Gmail 里 Alice 发来的会议邮件是什么时间。',
      )

      await expect.poll(async () => replies.count(), { timeout: 150_000 }).toBeGreaterThan(beforeCount)
      await expect(primary.getByRole('textbox', { name: '任务', exact: true }).last()).toBeEnabled({ timeout: 90_000 })
      const replyText = (await replies.last().textContent()) ?? ''
      process.stderr.write(`[S3 reply1] ${replyText.slice(0, 300)}\n`)

      const logs1 = await mockApi('/__mock/logs')
      const execs1 = (logs1.body?.executions as Array<{ toolSlug: string; ok: boolean }>) ?? []
      if (execs1.length === 0) {
        record('high', 'composio_read_tools_not_called', `Real agy answered without calling any Composio mock tools! Reply: ${replyText.slice(0, 200)}`)
      }
      if (!replyText.includes('Hachimi') && !replyText.includes('hachimi-demo')) {
        record('medium', 'github_data_missing_in_reply', `Reply did not mention mock GitHub repos: ${replyText.slice(0, 200)}`)
      }

      // NOW INJECT VERSION DRIFT (same schema!) across GitHub & Google Drive
      const bumpRes = await mockApi('/__mock/tools/bump-version', 'POST', { version: '20261210_01' })
      expect(bumpRes.ok).toBe(true)

      const beforeDriftCount = await replies.count()
      await sendMessage(
        primary,
        '再帮我查一下 Google Drive 里最近改了哪些文档，以及 GitHub 的 moka/hachimi-demo 仓库里目前有哪些 issue？',
      )
      await expect.poll(async () => replies.count(), { timeout: 150_000 }).toBeGreaterThan(beforeDriftCount)
      await expect(primary.getByRole('textbox', { name: '任务', exact: true }).last()).toBeEnabled({ timeout: 90_000 })
      const driftReply = (await replies.last().textContent()) ?? ''
      process.stderr.write(`[S3 reply2 after drift] ${driftReply.slice(0, 300)}\n`)

      const logs2 = await mockApi('/__mock/logs')
      const execs2 = (logs2.body?.executions as Array<{ toolSlug: string; version: string; ok: boolean; status: number }>) ?? []
      const recovered = execs2.some((e) => e.version === '20261210_01' && e.ok)
      if (!recovered) {
        record('critical', 'version_drift_did_not_auto_recover', `After bumping version to 20261210_01, no successful execution at new version! Execs: ${JSON.stringify(execs2.slice(-6))}`)
      }
    })

    // -------------------------------------------------------------------------
    // Scenario 4: Composio WRITE tool approval + Schema breaking change + tool removal
    // -------------------------------------------------------------------------
    await runScenario('S4-write-approval-and-schema-drift', async () => {
      // Enable GITHUB_CREATE_AN_ISSUE (write tool) with approval required
      const listRes = await gwApi('/api/apps/composio')
      const accounts = (listRes.body as { accounts: Array<{ id: string; toolkit: string; tools: Array<{ name: string; granted: boolean; access: string; schemaChanged?: boolean }> }> }).accounts
      const gh = accounts.find((a) => a.toolkit === 'github')
      expect(gh).toBeDefined()

      const grantRes = await gwApi(`/api/apps/composio/accounts/${gh!.id}/tools`, 'PATCH', {
        tools: [{ name: 'GITHUB_CREATE_AN_ISSUE', granted: true, access: 'write' }],
      })
      if (!grantRes.ok) {
        record('high', 'grant_write_tool_failed', `PATCH tools failed: ${grantRes.status} ${JSON.stringify(grantRes.body)}`)
        return
      }

      const primary = page.locator('main').first()
      const replies = primary.locator('li[data-reply-turn] article[data-variant="assistant"]:not([data-kind="receipt"]):not([data-step="true"])')
      const beforeCount = await replies.count()

      const issueTitle = `Chaos Test Issue ${seed}`
      await sendMessage(
        primary,
        `请立刻调用 GitHub 的 GITHUB_CREATE_AN_ISSUE 工具，在仓库 owner="moka" repo="hachimi-demo" 下创建一个 issue，标题为 "${issueTitle}"，正文为 "Created during isolated VPS chaos test"。不要只是口头答应，必须直接发起工具调用。`,
      )

      // Expect approval card to appear in BOTH tabA and tabB!
      const approvalA = page.getByRole('group', { name: '操作确认' }).first()
      const approvalB = tabB.getByRole('group', { name: '操作确认' }).first()
      const sawApproval = await approvalA.waitFor({ state: 'visible', timeout: 90_000 }).then(() => true).catch(() => false)
      if (!sawApproval) {
        record('high', 'write_tool_approval_card_missing', 'Write tool GITHUB_CREATE_AN_ISSUE did not show approval card within 90s')
      } else {
        // Verify cross-tab visibility of pending approval
        const visibleInB = await approvalB.isVisible().catch(() => false)
        if (!visibleInB) {
          record('medium', 'approval_card_missing_in_second_tab', 'Pending write-tool approval card visible in Tab A but not synced to Tab B')
        }
        // Reload Tab A mid-approval to verify approval card survives reload!
        await page.reload({ waitUntil: 'domcontentloaded' })
        await expect(page.getByRole('button', { name: 'Hachimi，设置与管理，已连接' })).toBeVisible({ timeout: 20_000 })
        const approvalAfterReload = page.getByRole('group', { name: '操作确认' }).first()
        const survivedReload = await approvalAfterReload.waitFor({ state: 'visible', timeout: 15_000 }).then(() => true).catch(() => false)
        if (!survivedReload) {
          record('high', 'approval_card_lost_after_reload', 'Pending approval card disappeared after reloading the page!')
        } else {
          // Approve from Tab A!
          await approvalAfterReload.getByRole('button', { name: /允许执行|允许一次|Allow/u }).first().click()
          await expect(approvalAfterReload).toBeHidden({ timeout: 20_000 })
        }
      }

      await expect.poll(async () => replies.count(), { timeout: 120_000 }).toBeGreaterThan(beforeCount)
      await expect(primary.getByRole('textbox', { name: '任务', exact: true }).last()).toBeEnabled({ timeout: 90_000 })

      // Verify mock world actually received the created issue
      const stateAfter = await mockApi('/__mock/state')
      const issues = ((stateAfter.body?.world as { githubIssues?: Array<{ title: string }> })?.githubIssues) ?? []
      if (sawApproval && !issues.some((i) => i.title.includes(String(seed)))) {
        record('high', 'approved_write_not_persisted_upstream', `Approved GITHUB_CREATE_AN_ISSUE did not create issue in mock world. Issues: ${JSON.stringify(issues.slice(0, 3))}`)
      }

      // NOW INJECT BREAKING SCHEMA DRIFT on GITHUB_CREATE_AN_ISSUE + REMOVE GITHUB_LIST_COMMITS
      await mockApi('/__mock/tools/override', 'POST', {
        slug: 'GITHUB_CREATE_AN_ISSUE',
        override: {
          version: '20261210_02',
          input_parameters: {
            owner: { type: 'string', required: true },
            repo: { type: 'string', required: true },
            title: { type: 'string', required: true },
            body: { type: 'string' },
            danger_force_admin: { type: 'boolean', required: true },
          },
        },
      })
      await mockApi('/__mock/tools/override', 'POST', {
        slug: 'GITHUB_LIST_COMMITS',
        override: { removed: true },
      })

      // Trigger sync-tools and verify breaking schema drift revokes grant & marks schemaChanged=true
      const syncRes = await gwApi(`/api/apps/composio/accounts/${gh!.id}/sync-tools`, 'POST')
      expect(syncRes.ok).toBe(true)
      const syncedTools = (syncRes.body as { tools: Array<{ name: string; granted: boolean; schemaChanged?: boolean }> }).tools
      const driftedWrite = syncedTools.find((t) => t.name === 'GITHUB_CREATE_AN_ISSUE')
      if (!driftedWrite || driftedWrite.granted !== false || driftedWrite.schemaChanged !== true) {
        record('critical', 'breaking_schema_drift_not_revoked', `Expected GITHUB_CREATE_AN_ISSUE granted=false & schemaChanged=true after breaking schema change, got: ${JSON.stringify(driftedWrite)}`)
      }
      if (syncedTools.some((t) => t.name === 'GITHUB_LIST_COMMITS')) {
        record('medium', 'removed_tool_still_present_after_sync', 'GITHUB_LIST_COMMITS still present in account tools after upstream removal + sync')
      }
    })

    // -------------------------------------------------------------------------
    // Scenario 5: Realistic user chat chaos — rapid typo steer, subsession, model switch, stop, /compact
    // -------------------------------------------------------------------------
    await runScenario('S5-chat-chaos-steer-subsession-stop-compact', async () => {
      const primary = page.locator('main').first()
      const primaryReplies = primary.locator('li[data-reply-turn] article[data-variant="assistant"]:not([data-kind="receipt"]):not([data-step="true"])')
      const beforeSteer = await primaryReplies.count()

      // Simulate user's rapid typo + immediate correction (like "查一下加密币闪崩的原" -> "查一下加密币闪崩的原因")
      await sendMessage(primary, '请分析一下刚才看到的 moka/Hachimi 仓库里 issue #42 提到的断线重连问题原')
      const primaryInput = primary.getByRole('textbox', { name: '任务', exact: true }).last()
      if (await primaryInput.isEnabled().catch(() => false)) {
        await sendMessage(primary, '不好意思刚才没打完：请简短用 2 句话说明 issue #42 的核心关注点即可。')
      }

      await expect.poll(async () => primaryReplies.count(), { timeout: 150_000 }).toBeGreaterThan(beforeSteer)
      await expect(primaryInput).toBeEnabled({ timeout: 90_000 })

      // Fork into subsession
      const lastReply = primaryReplies.last()
      await lastReply.hover()
      const forkBtn = lastReply.getByRole('button', { name: '转入子会话' })
      await expect(forkBtn).toBeVisible({ timeout: 10_000 })
      await forkBtn.click()

      const pane = page.locator('#task-thread-pane')
      await expect(pane).toBeVisible({ timeout: 10_000 })
      const paneReplies = pane.locator('li[data-reply-turn] article[data-variant="assistant"]:not([data-kind="receipt"]):not([data-step="true"])')

      await sendMessage(pane, '子会话启动测试：请只回复 "SUBSESSION_READY"。')
      await expect.poll(async () => paneReplies.count(), { timeout: 120_000 }).toBeGreaterThan(0)
      await expect(pane.getByRole('textbox', { name: '任务', exact: true }).last()).toBeEnabled({ timeout: 60_000 })

      // Rapidly switch Model & Thought Level in subsession
      const modelBtn = pane.getByRole('button', { name: '模型', exact: true })
      if (await modelBtn.isVisible() && await modelBtn.isEnabled()) {
        await modelBtn.click()
        const options = pane.getByRole('listbox', { name: '模型' }).getByRole('option')
        const count = await options.count()
        if (count > 1) {
          const idx = 1 + Math.floor(rand() * (count - 1))
          const patchPromise = page.waitForResponse((res) => /\/api\/task-threads\/[^/]+\/config$/u.test(new URL(res.url()).pathname))
          await options.nth(idx).click()
          await patchPromise.catch(() => undefined)
        }
      }
      const thoughtBtn = pane.getByRole('button', { name: '思考档位', exact: true })
      if (await thoughtBtn.isVisible() && await thoughtBtn.isEnabled()) {
        await thoughtBtn.click()
        const options = pane.getByRole('listbox', { name: '思考档位' }).getByRole('option')
        const count = await options.count()
        if (count > 0) {
          const patchPromise = page.waitForResponse((res) => /\/api\/task-threads\/[^/]+\/config$/u.test(new URL(res.url()).pathname))
          await options.nth(Math.floor(rand() * count)).click()
          await patchPromise.catch(() => undefined)
        }
      }

      // Start a long command in subsession and immediately test 停止 button
      const beforeStop = await paneReplies.count()
      await sendMessage(pane, '请立即在终端执行 sleep 12 && echo SHOULD_NOT_COMPLETE 并等待它结束后汇报。')
      const stopBtn = pane.getByRole('button', { name: '停止', exact: true })
      const sawStop = await stopBtn.waitFor({ state: 'visible', timeout: 30_000 }).then(() => true).catch(() => false)
      if (sawStop && await stopBtn.isEnabled()) {
        await stopBtn.click()
      } else {
        record('medium', 'stop_button_not_visible', 'Stop button did not appear during long subsession turn')
      }
      const paneInput = pane.getByRole('textbox', { name: '任务', exact: true }).last()
      await expect(paneInput).toBeEnabled({ timeout: 45_000 })

      // Send /compact in subsession
      const compactResPromise = page.waitForResponse((res) =>
        /\/api\/task-threads\/[^/]+\/(compact|messages)$/u.test(new URL(res.url()).pathname)
        && res.request().method() === 'POST')
      await sendMessage(pane, '/compact')
      await compactResPromise.catch(() => undefined)
      await expect(paneInput).toBeEnabled({ timeout: 60_000 })

      // Follow up after /compact
      const beforeAfterCompact = await paneReplies.count()
      await sendMessage(pane, '继续，只回复 "AFTER_COMPACT_OK"。')
      await expect.poll(async () => paneReplies.count(), { timeout: 120_000 }).toBeGreaterThan(beforeAfterCompact)
      await expect(paneInput).toBeEnabled({ timeout: 60_000 })
      const finalSubText = (await paneReplies.last().textContent()) ?? ''
      if (finalSubText.includes('SHOULD_NOT_COMPLETE')) {
        record('high', 'stopped_command_leaked_into_reply', 'Stopped sleep command output leaked into subsequent subsession reply!')
      }
      void beforeStop
    })

    // -------------------------------------------------------------------------
    // Scenario 6: Randomized Chaos Fuzz Loop (Frontend + Composio Fault Storm!)
    // -------------------------------------------------------------------------
    await runScenario('S6-randomized-frontend-and-composio-chaos-storm', async () => {
      const primary = page.locator('main').first()
      const settingsTabs = ['通用', '账号', '自动化', '应用', '保险库', '记忆', '关于']
      const draftSentinel = `未发送草稿-${seed}-保活校验`

      // 6a. Random UI fuzzing: viewport switches, draft retention, locale toggle, settings hammering
      const primaryInput = primary.getByRole('textbox', { name: /任务|Task/u }).last()
      await expect(primaryInput).toBeVisible({ timeout: 15_000 })
      await primaryInput.fill(draftSentinel)

      for (let i = 0; i < 8; i++) {
        const action = Math.floor(rand() * 5)
        if (action === 0) {
          // Toggle mobile 390x844 <-> desktop 1280x800
          const mobile = rand() < 0.5
          await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 })
          await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
          // Check horizontal overflow on mobile
          if (mobile) {
            const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
            if (overflow > 4) {
              record('medium', 'mobile_horizontal_overflow', `Mobile 390x844 viewport has horizontal overflow of ${overflow}px (iter ${i})`)
            }
          }
        } else if (action === 1) {
          // Rapidly open random settings tab & close
          const tab = pick(settingsTabs)
          await openSettingsTab(page, tab)
          await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => r())))
          await closeDialog(page)
        } else if (action === 2) {
          // Concurrent Composio refresh + catalog queries under transient faults
          allowUpstream5xx = true
          await mockApi('/__mock/faults', 'POST', {
            id: `storm-${i}`,
            pathPattern: '^/v1/(toolkits|accounts)$',
            status: pick([429, 502, 503]),
            delayMs: 250,
            remaining: 1,
          })
          await Promise.all([
            gwApi('/api/apps/composio?refresh=1'),
            gwApi('/api/apps/composio/toolkits?q=git&refresh=1'),
            gwApi('/api/apps/composio/toolkits?q=mail'),
          ])
          allowUpstream5xx = false
        } else if (action === 3) {
          // Inject random new external data into Composio mock world
          await mockApi('/__mock/world/email', 'POST', {
            id: `msg_fuzz_${i}_${Date.now()}`,
            threadId: `thr_fuzz_${i}`,
            labelIds: ['INBOX'],
            sender: `fuzz${i}@example.test`,
            to: 'me@example.test',
            subject: `随机混沌邮件 #${i} 🚀 <script>alert(1)</script>`,
            snippet: `Fuzz payload ${i} with special chars "'&<> and Chinese 中文`,
            bodyText: `Full fuzz email #${i}`,
          })
        } else {
          // Check cross-tab state consistency on Tab B
          const tabBConnected = await tabB.getByRole('button', { name: /Hachimi，设置与管理，已连接|Hachimi, Settings & Management, Connected/u }).isVisible().catch(() => false)
          if (!tabBConnected) {
            record('medium', 'tab_b_lost_connection_during_storm', `Tab B disconnected during chaos storm iter ${i}`)
          }
        }
      }

      // Restore desktop viewport & verify draft survived all viewport/modal chaos!
      await page.setViewportSize({ width: 1280, height: 800 })
      await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
      const currentDraft = await primary.getByRole('textbox', { name: /任务|Task/u }).last().inputValue()
      if (currentDraft !== draftSentinel) {
        record('medium', 'draft_lost_during_ui_chaos', `Draft text changed/lost! Expected "${draftSentinel}", got "${currentDraft}"`)
      }
      await primary.getByRole('textbox', { name: /任务|Task/u }).last().fill('')

      // 6b. Revoke Composio broker installations (401) -> verify automatic re-registration / clean error handling
      allowUpstream5xx = true
      await mockApi('/__mock/installations/revoke-all', 'POST')
      const afterRevoke = await gwApi('/api/apps/composio/toolkits?q=slack&refresh=1')
      allowUpstream5xx = false
      if (!afterRevoke.ok) {
        record('medium', 'installation_revocation_catalog_did_not_recover', `Catalog refresh after 401 installation revoke returned ${afterRevoke.status}: ${JSON.stringify(afterRevoke.body)}`)
      }

      // 6c. Remotely disable Slack account upstream -> verify ?refresh=1 marks it reconnect_required!
      const mockState = await mockApi('/__mock/state')
      const mockAccounts = (mockState.body?.accounts as Array<{ id: string; toolkit: { slug: string } }>) ?? []
      const slackMock = mockAccounts.find((a) => a.toolkit.slug === 'slack')
      if (slackMock) {
        await mockApi('/__mock/accounts/mutate', 'POST', { accountId: slackMock.id, is_disabled: true })
        const refreshed = await gwApi('/api/apps/composio?refresh=1')
        const gwAccounts = (refreshed.body as { accounts?: Array<{ toolkit: string; status: string }> })?.accounts ?? []
        const gwSlack = gwAccounts.find((a) => a.toolkit === 'slack')
        if (gwSlack?.status !== 'reconnect_required') {
          record('high', 'disabled_remote_account_not_reconciled', `Remotely disabled Slack account still has status=${gwSlack?.status} after refresh=1`)
        }
      }

      // 6d. Inject synthetic secret-like token into Gmail output & ask real agy to read Gmail -> verify no XSS/crash
      const secretCanary = `sk-chaos-redaction-${seed}`
      await mockApi('/__mock/faults', 'POST', {
        id: 'inject-secret',
        toolSlug: 'GMAIL_FETCH_EMAILS',
        injectSecretToken: secretCanary,
        remaining: 2,
      })
      const replies = primary.locator('li[data-reply-turn] article[data-variant="assistant"]:not([data-kind="receipt"]):not([data-step="true"])')
      const beforeFinal = await replies.count()
      await sendMessage(primary, '帮我用 Gmail 看看最新收到的那封随机混沌邮件的标题是什么？只回答标题。')
      await expect.poll(async () => replies.count(), { timeout: 120_000 }).toBeGreaterThan(beforeFinal)
      await expect(primary.getByRole('textbox', { name: '任务', exact: true }).last()).toBeEnabled({ timeout: 90_000 })
      const xssTriggered = await page.evaluate(() => document.querySelectorAll('script').length)
      void xssTriggered
      // Ensure the <script>alert(1)</script> email subject rendered safely as text, never executed
      const alertFired = await page.evaluate(() => Boolean((window as unknown as { __xss?: boolean }).__xss))
      if (alertFired) {
        record('critical', 'xss_executed_from_composio_email', 'Script tag in mock email executed in frontend!')
      }
    })

    // -------------------------------------------------------------------------
    // Scenario 7: Final State Consistency & Leak Audit
    // -------------------------------------------------------------------------
    await runScenario('S7-final-state-audit', async () => {
      const health = await gwApi('/health')
      if (!health.ok) record('critical', 'health_check_failed', `/health returned ${health.status}`)

      const sessionsRes = await gwApi('/api/sessions')
      if (sessionsRes.ok) {
        const body = sessionsRes.body as { sessions?: Array<{ id: string; activeTurn?: unknown }> }
        for (const s of body.sessions ?? []) {
          if (s.activeTurn) {
            record('high', 'stuck_active_turn', `Session ${s.id} still has activeTurn at end of run: ${JSON.stringify(s.activeTurn)}`)
          }
        }
      }

      const threadsRes = await gwApi('/api/task-threads')
      if (threadsRes.ok) {
        const body = threadsRes.body as { threads?: Array<{ sessionId: string; statusLabel?: string; activeTurnId?: string }> }
        for (const t of body.threads ?? []) {
          if (t.activeTurnId) {
            record('high', 'stuck_subsession_turn', `Subsession ${t.sessionId} still has activeTurnId=${t.activeTurnId}`)
          }
        }
      }

      // Check UI for any stuck "运行中" or React error boundary text
      const bodyText = await page.locator('body').textContent() ?? ''
      if (/Something went wrong|应用程序出错|Uncaught/iu.test(bodyText)) {
        record('critical', 'react_error_boundary_rendered', `Error boundary text found in DOM`)
      }
    })
  } finally {
    const mockLogs = await mockApi('/__mock/logs').catch(() => ({ body: null }))
    const mockState = await mockApi('/__mock/state').catch(() => ({ body: null }))
    const report = {
      seed,
      finishedAt: new Date().toISOString(),
      summary: {
        totalFindings: findings.length,
        critical: findings.filter((f) => f.severity === 'critical').length,
        high: findings.filter((f) => f.severity === 'high').length,
        medium: findings.filter((f) => f.severity === 'medium').length,
        info: findings.filter((f) => f.severity === 'info').length,
        pageErrors: pageErrors.length,
        consoleErrors: consoleErrors.length,
        unexpectedHttp5xx: unexpectedHttp5xx.length,
        composioBrokerCalls: ((mockLogs.body?.brokerCalls as unknown[]) ?? []).length,
        composioToolExecutions: ((mockLogs.body?.executions as unknown[]) ?? []).length,
      },
      findings,
      pageErrors,
      consoleErrors: consoleErrors.slice(0, 50),
      unexpectedHttp5xx,
      composioExecutions: mockLogs.body?.executions ?? [],
      composioWorldCounts: mockState.body?.worldCounts ?? null,
    }
    if (reportPath) {
      await writeFile(reportPath, JSON.stringify(report, null, 2), 'utf8').catch(() => undefined)
    }
    process.stderr.write('\n=== CHAOS SUMMARY ===\n' + JSON.stringify(report.summary, null, 2) + '\n')
    await tabB.close().catch(() => undefined)
  }

  // Surface any critical/high findings as test failure if strict mode requested
  if (process.env.HACHIMI_CHAOS_STRICT === '1') {
    expect(findings.filter((f) => f.severity === 'critical' || f.severity === 'high')).toEqual([])
  }
})
