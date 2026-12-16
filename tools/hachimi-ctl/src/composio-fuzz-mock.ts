import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import {
  ambientResponseSchema,
  appOauthResultSchema,
  appOauthStartSchema,
  composioAccountSchema,
  composioAppsSchema,
  primaryBootstrapSchema,
} from '@hachimi/protocol'
import { startComposioMock } from './composio-mock/server.ts'
import type { ComposioMockOptions, ComposioMockServer } from './composio-mock/server.ts'
import type {
  MockCalendarEvent,
  MockDriveFile,
  MockEmail,
  MockGithubIssue,
  MockSlackMessage,
  MockToolkitSlug,
} from './composio-mock/types.ts'

export const SUPPORTED_FUZZ_TOOLKITS = [
  'gmail',
  'github',
  'googledrive',
  'slack',
  'googlecalendar',
  'notion',
  'linear',
  'outlook',
  'confluence',
  'todoist',
] as const

const TOOLKIT_LABELS: Record<MockToolkitSlug, string> = {
  gmail: 'Fuzz Gmail',
  github: 'Fuzz GitHub',
  googledrive: 'Fuzz Google Drive',
  slack: 'Fuzz Slack',
  googlecalendar: 'Fuzz Google Calendar',
  notion: 'Fuzz Notion',
  linear: 'Fuzz Linear',
  outlook: 'Fuzz Outlook',
  confluence: 'Fuzz Confluence',
  todoist: 'Fuzz Todoist',
}

export type ComposioFuzzTarget = {
  gatewayUrl: string
  authToken: string
  composioBrokerUrl?: string | null
  composioControlUrl?: string | null
  composioControlToken?: string | null
}

export type ComposioEmitEventInput = {
  toolkit?: MockToolkitSlug
  subject?: string
  from?: string
  snippet?: string
  body?: string
  timestampMs?: number
}

export type ComposioFuzzMock = {
  brokerUrl: string
  controlUrl: string
  controlToken: string
  mock: ComposioMockServer
  close: () => Promise<void>
}

export function isSupportedFuzzToolkit(value: string): value is MockToolkitSlug {
  return (SUPPORTED_FUZZ_TOOLKITS as readonly string[]).includes(value)
}

export async function provisionTempVaultKeys(rootDir: string): Promise<string> {
  const vaultKeysPath = join(rootDir, 'vault.keys.json')
  await writeFile(
    vaultKeysPath,
    JSON.stringify({
      currentKeyId: 'fuzz1',
      keys: { fuzz1: randomBytes(32).toString('base64') },
    }),
    { mode: 0o600 },
  )
  return vaultKeysPath
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  if (!chunks.length) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  return JSON.parse(text) as Record<string, unknown>
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(payload))
}

function authorizeBearer(header: string | undefined, expectedToken: string): boolean {
  if (!header || !header.startsWith('Bearer ')) return false
  const actual = Buffer.from(header.slice('Bearer '.length), 'utf8')
  const expected = Buffer.from(expectedToken, 'utf8')
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

async function closeHttpServer(server: Server): Promise<void> {
  const closed = once(server, 'close')
  server.close()
  server.closeAllConnections()
  await closed
}

function emitEventIntoWorld(mock: ComposioMockServer, input: ComposioEmitEventInput) {
  const toolkit: MockToolkitSlug = input.toolkit ?? 'gmail'
  const ts = typeof input.timestampMs === 'number' && Number.isFinite(input.timestampMs)
    ? Math.trunc(input.timestampMs)
    : Date.now()
  const nonce = randomBytes(3).toString('hex')

  if (toolkit === 'gmail') {
    const subject = input.subject?.trim() || '紧急外部告警：线上网关延迟异常'
    const sender = input.from?.trim() || 'oncall@external.example'
    const snippet = input.snippet?.trim() || '监测到外部核心链路延迟超过阈值，需要立即排查并确认回滚策略。'
    const bodyText = input.body?.trim() || `${snippet}\n\n来源：ui-fuzz-sandbox 合成外部事件 (${nonce})`
    const email: MockEmail = {
      id: `msg_fuzz_${ts}_${nonce}`,
      threadId: `thr_fuzz_${ts}_${nonce}`,
      labelIds: ['INBOX', 'UNREAD'],
      sender,
      to: 'me@example.test',
      subject,
      snippet,
      bodyText,
      timestampMs: ts,
    }
    mock.world.emails.unshift(email)
    return { toolkit, event: email }
  }

  if (toolkit === 'github') {
    const title = input.subject?.trim() || `Fuzz external issue (${nonce})`
    const body = input.body?.trim() || input.snippet?.trim() || 'Synthetic external GitHub issue emitted during UI fuzzing.'
    const number = mock.world.githubIssues.filter((i) => i.repoFullName === 'moka/hachimi-demo').length + 200
    const issue: MockGithubIssue = {
      id: 7000 + mock.world.githubIssues.length + 1,
      number,
      repoFullName: 'moka/hachimi-demo',
      repoPrivate: false,
      title,
      body,
      state: 'open',
      labels: ['external-trigger'],
      updated_at: new Date(ts).toISOString(),
    }
    mock.world.githubIssues.unshift(issue)
    return { toolkit, event: issue }
  }

  if (toolkit === 'googlecalendar') {
    const event: MockCalendarEvent = {
      id: `evt_fuzz_${ts}_${nonce}`,
      summary: input.subject?.trim() || '紧急外部同步会变更通知',
      description: input.snippet?.trim() || input.body?.trim() || '会议时间已提前至 15 分钟后。',
      startIso: new Date(ts + 15 * 60_000).toISOString(),
      endIso: new Date(ts + 45 * 60_000).toISOString(),
      updatedIso: new Date(ts).toISOString(),
      status: 'confirmed',
    }
    mock.world.calendarEvents.unshift(event)
    return { toolkit, event }
  }

  if (toolkit === 'slack') {
    const msg: MockSlackMessage = {
      channelId: 'C01HACHIMI',
      ts: `${Math.floor(ts / 1000)}.${String((mock.world.slackMessages.length + 1) % 999_999).padStart(6, '0')}`,
      user: 'U02ALICE',
      username: input.from?.trim() || 'alice',
      text: input.snippet?.trim() || input.subject?.trim() || '紧急通知：生产发布窗口变更，请立刻确认。',
      type: 'message',
    }
    mock.world.slackMessages.push(msg)
    return { toolkit, event: msg }
  }

  if (toolkit === 'googledrive') {
    const file: MockDriveFile = {
      id: `doc_fuzz_${ts}_${nonce}`,
      name: input.subject?.trim() || `external-alert-${nonce}.md`,
      mimeType: 'text/markdown',
      description: input.snippet?.trim() || 'Synthetic external Google Drive document update.',
      modifiedTime: new Date(ts).toISOString(),
      trashed: false,
      lastModifyingUser: { me: false, displayName: input.from?.trim() || 'External Collaborator' },
      content: input.body?.trim() || input.snippet?.trim() || '# External Update\nSynthetic fuzz document content.',
    }
    mock.world.driveFiles.unshift(file)
    return { toolkit, event: file }
  }

  throw new Error(`Unsupported event emission toolkit: ${toolkit}`)
}

export async function startComposioFuzzMock(options: ComposioMockOptions = {}): Promise<ComposioFuzzMock> {
  const mock = await startComposioMock(options)
  const controlToken = randomBytes(24).toString('base64url')

  const controlServer = createServer(async (request, response) => {
    if (!authorizeBearer(request.headers.authorization, controlToken)) {
      return sendJson(response, 401, { error: 'unauthorized' })
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    try {
      if (url.pathname === '/health' && request.method === 'GET') {
        return sendJson(response, 200, {
          ok: true,
          brokerUrl: mock.brokerUrl,
          accountsCount: mock.accounts.size,
          emailsCount: mock.world.emails.length,
        })
      }

      if (url.pathname === '/state' && request.method === 'GET') {
        return sendJson(response, 200, {
          brokerUrl: mock.brokerUrl,
          accounts: [...mock.accounts.values()].map(({ callbackUrl: _cb, ...rest }) => rest),
          worldCounts: {
            emails: mock.world.emails.length,
            githubIssues: mock.world.githubIssues.length,
            driveFiles: mock.world.driveFiles.length,
            slackMessages: mock.world.slackMessages.length,
            calendarEvents: mock.world.calendarEvents.length,
            notionPages: mock.world.notionPages.length,
            linearIssues: mock.world.linearIssues.length,
          },
          brokerCallsCount: mock.brokerCalls.length,
          executionsCount: mock.executions.length,
        })
      }

      if (url.pathname === '/oauth/complete' && request.method === 'POST') {
        const body = await readJsonBody(request)
        const target = typeof body.authorizeUrl === 'string' && body.authorizeUrl
          ? body.authorizeUrl
          : typeof body.accountId === 'string' && body.accountId
            ? body.accountId
            : null
        const activate = body.activate !== false
        const status = typeof body.status === 'string' && body.status ? body.status : 'success'

        const completed: Array<{ accountId: string; toolkit: string; callbackUrl: string }> = []
        if (target) {
          const result = mock.completeOAuth(target, activate, status)
          const acct = mock.accounts.get(result.accountId)
          completed.push({
            accountId: result.accountId,
            toolkit: acct?.toolkit.slug ?? 'unknown',
            callbackUrl: result.callbackUrl,
          })
        } else {
          for (const account of mock.accounts.values()) {
            if (account.status !== 'INITIATED') continue
            try {
              const result = mock.completeOAuth(account.id, activate, status)
              completed.push({
                accountId: result.accountId,
                toolkit: account.toolkit.slug,
                callbackUrl: result.callbackUrl,
              })
            } catch {
              // Skip initiated accounts without a stored callbackUrl.
            }
          }
        }
        return sendJson(response, 200, { completed })
      }

      if (url.pathname === '/events/emit' && request.method === 'POST') {
        const body = await readJsonBody(request)
        const rawToolkit = typeof body.toolkit === 'string' && body.toolkit ? body.toolkit : 'gmail'
        if (!isSupportedFuzzToolkit(rawToolkit)) {
          return sendJson(response, 400, { error: `unsupported_toolkit: ${rawToolkit}` })
        }
        const emitted = emitEventIntoWorld(mock, {
          toolkit: rawToolkit,
          subject: typeof body.subject === 'string' ? body.subject : undefined,
          from: typeof body.from === 'string' ? body.from : undefined,
          snippet: typeof body.snippet === 'string' ? body.snippet : undefined,
          body: typeof body.body === 'string' ? body.body : undefined,
          timestampMs: typeof body.timestampMs === 'number' ? body.timestampMs : undefined,
        })
        return sendJson(response, 201, { ok: true, ...emitted })
      }

      return sendJson(response, 404, { error: 'not_found' })
    } catch (error) {
      return sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  try {
    controlServer.listen(0, '127.0.0.1')
    await once(controlServer, 'listening')
    const addr = controlServer.address()
    if (!addr || typeof addr === 'string') throw new Error('composio_fuzz_control_listen_failed')
    const controlUrl = `http://127.0.0.1:${addr.port}`

    return {
      brokerUrl: mock.brokerUrl,
      controlUrl,
      controlToken,
      mock,
      async close() {
        await Promise.all([closeHttpServer(controlServer), mock.close()])
      },
    }
  } catch (error) {
    await mock.close().catch(() => {})
    throw error
  }
}

function requireComposioMock(state: ComposioFuzzTarget): { controlUrl: string; controlToken: string } {
  if (!state.composioControlUrl || !state.composioControlToken) {
    throw new Error('Composio mock is not enabled for this sandbox run. Start with --with-composio-mock.')
  }
  return { controlUrl: state.composioControlUrl, controlToken: state.composioControlToken }
}

async function gatewayJson<T>(
  state: ComposioFuzzTarget,
  path: string,
  options: { method?: string; body?: unknown; expectedStatuses?: number[] } = {},
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${state.gatewayUrl}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      Authorization: 'Bearer ' + state.authToken,
      'Accept-Language': 'zh-CN',
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.timeout(10_000),
  })
  const expected = options.expectedStatuses ?? [200]
  if (!expected.includes(res.status)) {
    throw new Error(`Gateway ${options.method ?? 'GET'} ${path} failed (${res.status}): ${await res.text()}`)
  }
  if (res.status === 204) return { status: 204, data: undefined as T }
  return { status: res.status, data: (await res.json()) as T }
}

async function controlJson<T>(
  controlUrl: string,
  controlToken: string,
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<T> {
  const res = await fetch(`${controlUrl}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      Authorization: 'Bearer ' + controlToken,
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) {
    throw new Error(`Composio mock control ${options.method ?? 'GET'} ${path} failed (${res.status}): ${await res.text()}`)
  }
  return (await res.json()) as T
}

export async function connectComposioAccount(
  state: ComposioFuzzTarget,
  options: { toolkit: string; alias?: string; grantWrites?: boolean },
) {
  const { controlUrl, controlToken } = requireComposioMock(state)
  const toolkit = options.toolkit.trim().toLowerCase()
  if (!isSupportedFuzzToolkit(toolkit)) {
    throw new Error(`Unsupported toolkit "${options.toolkit}". Supported: ${SUPPORTED_FUZZ_TOOLKITS.join(', ')}`)
  }
  const label = options.alias?.trim() || TOOLKIT_LABELS[toolkit]

  const createdRaw = await gatewayJson<unknown>(state, '/api/apps/composio/accounts', {
    method: 'POST',
    body: { toolkit, label },
    expectedStatuses: [201],
  })
  const created = composioAccountSchema.parse(createdRaw.data)

  const startedRaw = await gatewayJson<unknown>(state, `/api/apps/composio/accounts/${created.id}/connect`, {
    method: 'POST',
    expectedStatuses: [200],
  })
  const started = appOauthStartSchema.parse(startedRaw.data)

  const oauthMock = await controlJson<{ completed: Array<{ accountId: string; toolkit: string; callbackUrl: string }> }>(
    controlUrl,
    controlToken,
    '/oauth/complete',
    { method: 'POST', body: { authorizeUrl: started.authorizeUrl } },
  )
  const completedEntry = oauthMock.completed[0]
  if (!completedEntry) throw new Error('Mock OAuth completion returned no callback URL')

  const oauthResultRaw = await gatewayJson<unknown>(state, '/api/apps/oauth/complete', {
    method: 'POST',
    body: { callbackUrl: completedEntry.callbackUrl },
    expectedStatuses: [200],
  })
  appOauthResultSchema.parse(oauthResultRaw.data)

  let grantedWriteTools: string[] = []
  if (options.grantWrites) {
    const appsBefore = composioAppsSchema.parse((await gatewayJson<unknown>(state, '/api/apps/composio')).data)
    const acct = appsBefore.accounts.find((a) => a.id === created.id)
    const writeTools = (acct?.tools ?? []).filter((t) => t.access === 'write' && !t.granted)
    if (writeTools.length > 0) {
      await gatewayJson<unknown>(state, `/api/apps/composio/accounts/${created.id}/tools`, {
        method: 'PATCH',
        body: { tools: writeTools.map((t) => ({ name: t.name, granted: true })) },
        expectedStatuses: [200],
      })
      grantedWriteTools = writeTools.map((t) => t.name)
    }
  }

  const [appsRes, ambientRes] = await Promise.all([
    gatewayJson<unknown>(state, '/api/apps/composio'),
    gatewayJson<unknown>(state, '/api/ambient?v=2'),
  ])
  const apps = composioAppsSchema.parse(appsRes.data)
  const ambient = ambientResponseSchema.parse(ambientRes.data)
  const account = apps.accounts.find((a) => a.id === created.id)
  const ambientGrant = ambient.grants.find((g) => g.accountId === created.id) ?? null

  return {
    ok: true,
    accountId: created.id,
    connectedAccountId: account?.connectedAccountId ?? completedEntry.accountId,
    toolkit,
    label,
    status: account?.status ?? 'ready',
    toolCount: account?.tools.length ?? 0,
    grantedWriteTools,
    ambientGrant: ambientGrant
      ? {
          id: ambientGrant.id,
          enabled: ambientGrant.enabled,
          lastStatus: ambientGrant.lastStatus,
          grantGeneration: ambientGrant.grantGeneration,
        }
      : null,
  }
}

export async function completePendingComposioOAuth(
  state: ComposioFuzzTarget,
  options: { authorizeUrl?: string; accountId?: string } = {},
) {
  const { controlUrl, controlToken } = requireComposioMock(state)
  const oauthMock = await controlJson<{ completed: Array<{ accountId: string; toolkit: string; callbackUrl: string }> }>(
    controlUrl,
    controlToken,
    '/oauth/complete',
    {
      method: 'POST',
      body: {
        ...(options.authorizeUrl ? { authorizeUrl: options.authorizeUrl } : {}),
        ...(options.accountId ? { accountId: options.accountId } : {}),
      },
    },
  )

  const results: Array<{
    accountId: string
    toolkit: string
    ok: boolean
    targetId?: string
    error?: string
  }> = []

  for (const item of oauthMock.completed) {
    try {
      const res = await gatewayJson<unknown>(state, '/api/apps/oauth/complete', {
        method: 'POST',
        body: { callbackUrl: item.callbackUrl },
        expectedStatuses: [200],
      })
      const parsed = appOauthResultSchema.parse(res.data)
      results.push({ accountId: item.accountId, toolkit: item.toolkit, ok: true, targetId: parsed.targetId })
    } catch (error) {
      results.push({
        accountId: item.accountId,
        toolkit: item.toolkit,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const ambient = ambientResponseSchema.parse((await gatewayJson<unknown>(state, '/api/ambient?v=2')).data)
  return {
    ok: results.every((r) => r.ok),
    completedCount: results.filter((r) => r.ok).length,
    results,
    invitedGrants: ambient.grants
      .filter((g) => g.lastStatus === 'invited')
      .map((g) => ({ id: g.id, accountId: g.accountId, label: g.label, grantGeneration: g.grantGeneration })),
  }
}

export async function emitComposioEvent(
  state: ComposioFuzzTarget,
  options: ComposioEmitEventInput & { triggerSync?: boolean } = {},
) {
  const { controlUrl, controlToken } = requireComposioMock(state)
  const toolkit: MockToolkitSlug = options.toolkit ?? 'gmail'

  const emitted = await controlJson<{ ok: boolean; toolkit: MockToolkitSlug; event: Record<string, unknown> }>(
    controlUrl,
    controlToken,
    '/events/emit',
    {
      method: 'POST',
      body: {
        toolkit,
        ...(options.subject !== undefined ? { subject: options.subject } : {}),
        ...(options.from !== undefined ? { from: options.from } : {}),
        ...(options.snippet !== undefined ? { snippet: options.snippet } : {}),
        ...(options.body !== undefined ? { body: options.body } : {}),
        timestampMs: options.timestampMs ?? Date.now(),
      },
    },
  )

  const triggeredGrants: Array<{ grantId: string; accountId: string; mode: 'pause_enable_resync' | 'already_due' }> = []
  const skippedGrants: Array<{ grantId: string; accountId: string; lastStatus: string; enabled: boolean }> = []

  if (options.triggerSync !== false) {
    // Ensure event timestamp is strictly < Date.now() when ambient scheduler ticks.
    await delay(50)
    const [appsRes, ambientRes] = await Promise.all([
      gatewayJson<unknown>(state, '/api/apps/composio'),
      gatewayJson<unknown>(state, '/api/ambient?v=2'),
    ])
    const apps = composioAppsSchema.parse(appsRes.data)
    const ambient = ambientResponseSchema.parse(ambientRes.data)
    const accountIds = new Set(apps.accounts.filter((a) => a.toolkit === toolkit && a.status === 'ready').map((a) => a.id))

    for (const grant of ambient.grants) {
      if (!accountIds.has(grant.accountId)) continue
      if (grant.enabled && (grant.lastStatus === 'ready' || grant.lastStatus === 'synced')) {
        if (grant.lastSyncAtMs !== null) {
          // Sanctioned gateway path: pause -> enable preserves cursor & scopeStartedAtMs while clearing lastSyncAtMs so the scheduler polls on its next tick.
          await gatewayJson<void>(state, `/api/ambient/sources/${grant.id}`, {
            method: 'PATCH',
            body: { action: 'pause', grantGeneration: grant.grantGeneration },
            expectedStatuses: [204],
          })
          await gatewayJson<void>(state, `/api/ambient/sources/${grant.id}`, {
            method: 'PATCH',
            body: { action: 'enable', grantGeneration: grant.grantGeneration + 1 },
            expectedStatuses: [204],
          })
          triggeredGrants.push({ grantId: grant.id, accountId: grant.accountId, mode: 'pause_enable_resync' })
        } else {
          triggeredGrants.push({ grantId: grant.id, accountId: grant.accountId, mode: 'already_due' })
        }
      } else {
        skippedGrants.push({
          grantId: grant.id,
          accountId: grant.accountId,
          lastStatus: grant.lastStatus,
          enabled: grant.enabled,
        })
      }
    }
  }

  return {
    ok: true,
    toolkit: emitted.toolkit,
    event: emitted.event,
    triggeredGrants,
    skippedGrants,
  }
}

export async function disconnectComposioAccount(
  state: ComposioFuzzTarget,
  options: { accountId?: string; toolkit?: string },
) {
  if (!options.accountId && !options.toolkit) {
    throw new Error('Usage: composio-disconnect --account-id <id> | --toolkit <slug> [--run-id <id>]')
  }
  const apps = composioAppsSchema.parse((await gatewayJson<unknown>(state, '/api/apps/composio')).data)
  const targetToolkit = options.toolkit?.trim().toLowerCase()
  const matched = apps.accounts.filter((account) => {
    if (options.accountId) {
      return account.id === options.accountId || account.connectedAccountId === options.accountId
    }
    return account.toolkit === targetToolkit
  })

  const disconnected: Array<{ accountId: string; toolkit: string; status: string }> = []
  for (const account of matched) {
    if (account.status === 'draft') {
      await gatewayJson<void>(state, `/api/apps/composio/accounts/${account.id}`, {
        method: 'DELETE',
        expectedStatuses: [204],
      })
      disconnected.push({ accountId: account.id, toolkit: account.toolkit, status: 'deleted' })
    } else {
      const res = await gatewayJson<unknown>(state, `/api/apps/composio/accounts/${account.id}/disconnect`, {
        method: 'POST',
        expectedStatuses: [200],
      })
      const parsed = composioAccountSchema.parse(res.data)
      disconnected.push({ accountId: parsed.id, toolkit: parsed.toolkit, status: parsed.status })
    }
  }

  return {
    ok: true,
    disconnectedCount: disconnected.length,
    disconnected,
  }
}

export function withAmbientActiveHours<T extends { environment: { HOME: string; PATH: string; LANG: string } }>(
  isolation: T,
  activeHours = '00:00-00:00',
): T {
  const environment = { ...isolation.environment, HACHIMI_AMBIENT_ACTIVE_HOURS: activeHours } as T['environment']
  return { ...isolation, environment }
}

export function ambientFuzzVariants(): Record<string, unknown>[] {
  const chunk = (text: string) => [{ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } }]
  return [
    { channel: 'AMBIENT_TRIAGE', steps: chunk('{"keep":[]}') },
    { channel: 'AMBIENT_EXTRACT', steps: chunk('{"watches":[]}') },
    { channel: 'AMBIENT_SURPRISE', steps: chunk('{"notify":false}') },
    { channel: 'worker', startsWith: 'AMBIENT_META_TRIAGE', steps: chunk('{"keep":[],"inspect":[]}') },
    { channel: 'worker', startsWith: 'AMBIENT_ALERT_TRIAGE', steps: chunk('{"candidates":[0]}') },
    {
      channel: 'worker',
      startsWith: 'AMBIENT_ALERT_JUDGE',
      steps: chunk(JSON.stringify({
        alerts: [{
          slot: 0,
          urgency: 'high',
          title: '外部数据源重要提醒',
          summary: '监测到已连接外部数据源的新紧急事件，请及时确认并跟进处理。',
        }],
      })),
    },
  ]
}

export function composioWriteSteps() {
  return {
    routerSteps: [
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好的，我派发后台任务调用已连接的 GitHub 写入工具创建 Issue，执行前会请你审批确认。' } } },
      {
        type: 'coord_call',
        name: 'dispatch_worker',
        callId: `fuzz-composio-write-${randomBytes(3).toString('hex')}`,
        input: { dispatchKey: '$unique', title: '连接器写入审批任务', instruction: '调用 GITHUB_CREATE_AN_ISSUE 在 moka/hachimi-demo 创建 Issue', complexityScore: 0.7 },
      },
    ] as Record<string, unknown>[],
    workerSteps: [
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '准备调用 GitHub 写入工具 `GITHUB_CREATE_AN_ISSUE`，等待审批确认……\n' } } },
      {
        type: 'mcp_call',
        name: 'GITHUB_CREATE_AN_ISSUE',
        arguments: {
          owner: 'moka',
          repo: 'hachimi-demo',
          title: 'Fuzz Sandbox Connector Write Approval',
          body: 'Triggered by ui-fuzz-sandbox composio-write profile.',
        },
        expectPrefix: '',
      },
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n\n连接器写入调用流程已结束。' } } },
    ] as Record<string, unknown>[],
  }
}

export async function collectComposioXray(
  state: ComposioFuzzTarget,
  headers: Record<string, string>,
  bootstrap: ReturnType<typeof primaryBootstrapSchema.parse>,
): Promise<{ composio?: unknown; ambient?: unknown }> {
  if (!state.composioBrokerUrl) return {}
  let composio: unknown = null
  let ambient: unknown = null
  try {
    const [appsRes, ambientRes] = await Promise.all([
      fetch(`${state.gatewayUrl}/api/apps/composio`, { headers, signal: AbortSignal.timeout(5000) }),
      fetch(`${state.gatewayUrl}/api/ambient?v=2`, { headers, signal: AbortSignal.timeout(5000) }),
    ])
    if (appsRes.ok) {
      const parsedApps = composioAppsSchema.parse(await appsRes.json())
      composio = {
        managedBroker: parsedApps.managedBroker,
        accounts: parsedApps.accounts.map((a) => ({
          id: a.id,
          toolkit: a.toolkit,
          label: a.label,
          status: a.status,
          connectedAccountId: a.connectedAccountId ?? null,
          toolCount: a.tools.length,
          grantedWriteTools: a.tools.filter((t) => t.access === 'write' && t.granted).map((t) => t.name),
        })),
      }
    }
    if (ambientRes.ok) {
      const parsedAmbient = ambientResponseSchema.parse(await ambientRes.json())
      ambient = {
        grants: parsedAmbient.grants.map((g) => ({
          id: g.id,
          accountId: g.accountId,
          label: g.label,
          enabled: g.enabled,
          lastStatus: g.lastStatus,
          grantGeneration: g.grantGeneration,
          lastSyncAtMs: g.lastSyncAtMs,
        })),
        watchesCount: parsedAmbient.watches.length,
        systemNotices: bootstrap.tailMessages
          .filter((m) => m.kind === 'system_notice')
          .map((m) => ({ id: m.id, seq: m.seq, text: m.text })),
        ambientAlerts: bootstrap.tailMessages
          .filter((m) => m.ambientAlert !== undefined)
          .map((m) => ({ id: m.id, seq: m.seq, sourceLabel: m.ambientAlert!.sourceLabel, items: m.ambientAlert!.items })),
      }
    }
  } catch {
    // Ignore composio/ambient errors in xray.
  }
  return {
    ...(composio !== null ? { composio } : {}),
    ...(ambient !== null ? { ambient } : {}),
  }
}

export async function runComposioSubcommand(
  subcmd: string,
  rawArgs: string[],
  loadState: (runId?: string) => Promise<{ state: ComposioFuzzTarget }>,
): Promise<boolean> {
  if (subcmd === 'composio-connect') {
    const { values } = parseArgs({
      args: rawArgs,
      options: {
        toolkit: { type: 'string' },
        alias: { type: 'string' },
        'grant-writes': { type: 'boolean', default: false },
        'run-id': { type: 'string' },
      },
    })
    if (!values.toolkit) {
      throw new Error(`Usage: composio-connect --toolkit <${SUPPORTED_FUZZ_TOOLKITS.join('|')}> [--alias <label>] [--grant-writes] [--run-id <id>]`)
    }
    const { state } = await loadState(values['run-id'])
    const result = await connectComposioAccount(state, {
      toolkit: values.toolkit,
      alias: values.alias,
      grantWrites: values['grant-writes'],
    })
    process.stdout.write(JSON.stringify(result, null, 2) + '\n')
    return true
  }

  if (subcmd === 'composio-complete-oauth') {
    const { values } = parseArgs({
      args: rawArgs,
      options: {
        'authorize-url': { type: 'string' },
        'account-id': { type: 'string' },
        'run-id': { type: 'string' },
      },
    })
    const { state } = await loadState(values['run-id'])
    const result = await completePendingComposioOAuth(state, {
      authorizeUrl: values['authorize-url'],
      accountId: values['account-id'],
    })
    process.stdout.write(JSON.stringify(result, null, 2) + '\n')
    return true
  }

  if (subcmd === 'composio-emit-event') {
    const { values } = parseArgs({
      args: rawArgs,
      options: {
        toolkit: { type: 'string', default: 'gmail' },
        subject: { type: 'string' },
        from: { type: 'string' },
        snippet: { type: 'string' },
        body: { type: 'string' },
        'no-sync': { type: 'boolean', default: false },
        'run-id': { type: 'string' },
      },
    })
    const toolkit = values.toolkit.trim().toLowerCase()
    if (!isSupportedFuzzToolkit(toolkit)) {
      throw new Error(`Unsupported toolkit "${values.toolkit}". Supported: ${SUPPORTED_FUZZ_TOOLKITS.join(', ')}`)
    }
    const { state } = await loadState(values['run-id'])
    const result = await emitComposioEvent(state, {
      toolkit,
      subject: values.subject,
      from: values.from,
      snippet: values.snippet,
      body: values.body,
      triggerSync: !values['no-sync'],
    })
    process.stdout.write(JSON.stringify(result, null, 2) + '\n')
    return true
  }

  if (subcmd === 'composio-disconnect') {
    const { values } = parseArgs({
      args: rawArgs,
      options: {
        'account-id': { type: 'string' },
        toolkit: { type: 'string' },
        'run-id': { type: 'string' },
      },
    })
    const { state } = await loadState(values['run-id'])
    const result = await disconnectComposioAccount(state, {
      accountId: values['account-id'],
      toolkit: values.toolkit,
    })
    process.stdout.write(JSON.stringify(result, null, 2) + '\n')
    return true
  }

  return false
}
