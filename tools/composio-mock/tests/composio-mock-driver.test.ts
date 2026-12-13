import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  createSeedWorld,
  DEFAULT_TOOL_VERSION,
  executeMockTool,
  MOCK_TOOLKITS,
  parseMockExecutionLog,
  startComposioMock,
} from '../src/index.ts'
import type { ComposioWorldDriver, MockExecutionRecord, MockWorldMutationRecord } from '../src/index.ts'

async function brokerJson(url: string, path: string, options?: RequestInit) {
  const response = await fetch(url + path, options)
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : null }
}

async function connectToolkit(
  mock: Awaited<ReturnType<typeof startComposioMock>>,
  headers: Record<string, string>,
  toolkit: string,
) {
  const connect = await brokerJson(mock.brokerUrl, '/v1/accounts/connect', {
    method: 'POST',
    headers,
    body: JSON.stringify({ toolkit, callbackUrl: 'http://127.0.0.1:9999/mcp-oauth/callback' }),
  })
  expect(connect.status).toBe(201)
  const accountId = String(connect.body?.accountId)
  const redirectUrl = String(connect.body?.redirectUrl)
  const done = await brokerJson(mock.controlUrl, '/__mock/oauth/complete', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ authorizeUrl: redirectUrl }),
  })
  expect(done.status).toBe(200)
  return accountId
}

describe('@hachimi/composio-mock driver and 10-toolkit support', () => {
  it('controls timestamps via virtual clock now/setNow and exposes typed ComposioWorldDriver', async () => {
    let clockMs = Date.parse('2026-11-01T10:00:00.000Z')
    const mock = await startComposioMock({ now: () => clockMs })
    const driver: ComposioWorldDriver = mock.driver

    try {
      expect(MOCK_TOOLKITS.map((t) => t.slug)).toEqual([
        'gmail', 'github', 'googledrive', 'slack', 'googlecalendar',
        'notion', 'linear', 'outlook', 'confluence', 'todoist',
      ])
      expect(mock.world.emails[0]?.timestampMs).toBe(clockMs - 2 * 3_600_000)

      const reg = await brokerJson(mock.brokerUrl, '/v1/installations', { method: 'POST' })
      expect(reg.status).toBe(201)
      const headers = { authorization: `Bearer ${String(reg.body?.token)}`, 'content-type': 'application/json' }

      const gmailAccount = await connectToolkit(mock, headers, 'gmail')
      expect(mock.accounts.get(gmailAccount)?.createdAtMs).toBe(clockMs)

      // Advance clock by 5 hours and send email -> recorded timestamps must use virtual clock
      clockMs += 5 * 3_600_000
      const sendRes = await brokerJson(mock.brokerUrl, '/v1/tools/execute', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          connectedAccountId: gmailAccount,
          toolSlug: 'GMAIL_SEND_EMAIL',
          version: DEFAULT_TOOL_VERSION,
          arguments: { recipient_email: 'peer@example.test', subject: 'Clock Check', body: 'Virtual clock body' },
        }),
      })
      expect(sendRes.status).toBe(200)
      expect(sendRes.body?.successful).toBe(true)

      const execs = driver.getExecutions()
      expect(execs).toHaveLength(1)
      expect(execs[0]?.timestampMs).toBe(clockMs)
      expect(mock.world.emails[0]?.timestampMs).toBe(clockMs)

      driver.clearExecutions()
      expect(driver.getExecutions()).toHaveLength(0)

      // Swap clock function via setNow
      let swappedMs = Date.parse('2026-12-01T08:00:00.000Z')
      driver.setNow(() => swappedMs)
      driver.resetWorld()
      expect(mock.world.emails[0]?.timestampMs).toBe(swappedMs - 2 * 3_600_000)

      swappedMs += 60_000
      driver.seedWorld({
        emails: [{
          id: 'seeded_1',
          threadId: 'thr_seeded_1',
          labelIds: ['INBOX'],
          sender: 'seed@example.test',
          to: 'me@example.test',
          subject: 'Seeded Mail',
          snippet: 'Seeded snippet',
          bodyText: 'Seeded body',
          timestampMs: swappedMs,
        }],
      })
      expect(mock.world.emails).toHaveLength(1)
      expect(mock.world.emails[0]?.id).toBe('seeded_1')
    } finally {
      await mock.close()
    }
  })

  it('supports injectEvent across all 10 toolkits and executes outlook, confluence, todoist, and alternate tools', async () => {
    let clockMs = Date.parse('2026-11-15T12:00:00.000Z')
    const mock = await startComposioMock({ now: () => clockMs })
    const driver = mock.driver

    try {
      const reg = await brokerJson(mock.brokerUrl, '/v1/installations', { method: 'POST' })
      expect(reg.status).toBe(201)
      const headers = { authorization: `Bearer ${String(reg.body?.token)}`, 'content-type': 'application/json' }

      // Inject one event per toolkit at current virtual clock
      driver.injectEvent({
        toolkit: 'gmail',
        email: {
          id: 'inj_gmail_1',
          threadId: 'thr_inj_1',
          labelIds: ['INBOX'],
          sender: 'inj@example.test',
          to: 'me@example.test',
          subject: 'Injected Gmail',
          snippet: 'Injected Gmail snippet',
          bodyText: 'Injected Gmail body',
        },
      })
      driver.injectEvent({
        toolkit: 'slack',
        channel: { id: 'C02NEWCHAN', name: 'new-chan', is_member: true, is_im: false, is_mpim: false },
        message: { channelId: 'C02NEWCHAN', user: 'U09TEST', username: 'tester', text: 'Injected Slack message' },
      })
      driver.injectEvent({
        toolkit: 'github',
        kind: 'repo',
        repo: {
          id: 20001,
          full_name: 'oss/injected-repo',
          name: 'injected-repo',
          owner: { login: 'oss' },
          private: false,
          description: 'Injected repo',
          language: 'TypeScript',
          topics: ['eval'],
          starred: true,
          default_branch: 'main',
          files: {},
          commits: [],
        },
      })
      driver.injectEvent({
        toolkit: 'github',
        kind: 'issue',
        issue: {
          id: 20002,
          number: 99,
          repoFullName: 'oss/injected-repo',
          repoPrivate: false,
          title: 'Injected GH issue',
          body: 'Issue body',
          state: 'open',
          labels: ['bug'],
        },
      })
      driver.injectEvent({
        toolkit: 'googledrive',
        file: {
          id: 'inj_drive_1',
          name: 'injected-doc.md',
          mimeType: 'text/markdown',
          description: 'Injected Drive file',
          trashed: false,
          lastModifyingUser: { me: false, displayName: 'Alice' },
          content: 'Injected markdown content',
        },
      })
      driver.injectEvent({
        toolkit: 'googlecalendar',
        event: {
          id: 'inj_cal_1',
          summary: 'Injected Calendar Event',
          description: 'Calendar description',
          startIso: new Date(clockMs + 3_600_000).toISOString(),
          endIso: new Date(clockMs + 7_200_000).toISOString(),
          status: 'confirmed',
        },
      })
      driver.injectEvent({
        toolkit: 'notion',
        page: {
          id: 'inj_notion_1',
          object: 'page',
          title: 'Injected Notion Page',
          archived: false,
          inTrash: false,
          blocks: [{ id: 'blk_inj_1', text: 'Injected Notion block' }],
        },
      })
      driver.injectEvent({
        toolkit: 'linear',
        issue: {
          id: 'inj_lin_1',
          identifier: 'HAC-999',
          title: 'Injected Linear Issue',
          description: 'Injected Linear details',
          state: 'Todo',
          priority: 1,
        },
      })
      driver.injectEvent({
        toolkit: 'outlook',
        message: {
          id: 'inj_outlook_1',
          conversationId: 'conv_inj_1',
          folder: 'inbox',
          parentFolderId: 'inbox',
          fromAddress: 'outlook@example.test',
          fromName: 'Outlook Peer',
          subject: 'Injected Outlook Email',
          bodyPreview: 'Outlook preview',
          bodyText: 'Outlook full body',
        },
      })
      driver.injectEvent({
        toolkit: 'confluence',
        page: {
          id: 'inj_conf_1',
          title: 'Injected Confluence Page',
          status: 'current',
          bodyHtml: '<p>Injected Confluence body</p>',
        },
      })
      driver.injectEvent({
        toolkit: 'todoist',
        task: {
          id: 'inj_todo_1',
          content: 'Injected Todoist Task',
          description: 'Task details',
          isCompleted: false,
          isDeleted: false,
        },
      })

      expect(mock.world.emails[0]?.timestampMs).toBe(clockMs)
      expect(mock.world.slackMessages.at(-1)?.ts).toMatch(/^\d{10}\.\d{6}$/u)
      expect(mock.world.outlookMessages[0]?.receivedAtMs).toBe(clockMs)
      expect(mock.world.confluencePages[0]?.updatedAtIso).toBe(new Date(clockMs).toISOString())
      expect(mock.world.todoistTasks[0]?.addedAtIso).toBe(new Date(clockMs).toISOString())

      // Connect and execute Outlook, Confluence, Todoist, and Google Calendar alternate list tool
      const outlookAcc = await connectToolkit(mock, headers, 'outlook')
      const outlookList = await brokerJson(mock.brokerUrl, '/v1/tools/execute', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          connectedAccountId: outlookAcc,
          toolSlug: 'OUTLOOK_LIST_MAIL_FOLDER_MESSAGES',
          version: DEFAULT_TOOL_VERSION,
          arguments: { folder_id: 'inbox' },
        }),
      })
      expect(outlookList.status).toBe(200)
      const outlookRows = (outlookList.body?.data as { value: Array<{ id: string }> }).value
      expect(outlookRows.some((r) => r.id === 'inj_outlook_1')).toBe(true)

      const confluenceAcc = await connectToolkit(mock, headers, 'confluence')
      const confList = await brokerJson(mock.brokerUrl, '/v1/tools/execute', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          connectedAccountId: confluenceAcc,
          toolSlug: 'CONFLUENCE_GET_PAGES',
          version: DEFAULT_TOOL_VERSION,
          arguments: { status: ['current'] },
        }),
      })
      expect(confList.status).toBe(200)
      const confRows = (confList.body?.data as { results: Array<{ id: string }> }).results
      expect(confRows.some((r) => r.id === 'inj_conf_1')).toBe(true)

      const todoistAcc = await connectToolkit(mock, headers, 'todoist')
      const todoList = await brokerJson(mock.brokerUrl, '/v1/tools/execute', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          connectedAccountId: todoistAcc,
          toolSlug: 'TODOIST_GET_ALL_TASKS',
          version: DEFAULT_TOOL_VERSION,
          arguments: { limit: 40 },
        }),
      })
      expect(todoList.status).toBe(200)
      const todoRows = (todoList.body?.data as { results: Array<{ id: string }> }).results
      expect(todoRows.some((r) => r.id === 'inj_todo_1')).toBe(true)

      const calAcc = await connectToolkit(mock, headers, 'googlecalendar')
      const calFind = await brokerJson(mock.brokerUrl, '/v1/tools/execute', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          connectedAccountId: calAcc,
          toolSlug: 'GOOGLECALENDAR_FIND_EVENT',
          version: DEFAULT_TOOL_VERSION,
          arguments: { calendar_id: 'primary' },
        }),
      })
      expect(calFind.status).toBe(200)
      const calItems = (calFind.body?.data as { items: Array<{ id: string }> }).items
      expect(calItems.some((e) => e.id === 'inj_cal_1')).toBe(true)

      // Advance clock and verify write tool uses updated virtual clock
      clockMs += 10_000
      const createTask = await brokerJson(mock.brokerUrl, '/v1/tools/execute', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          connectedAccountId: todoistAcc,
          toolSlug: 'TODOIST_CREATE_TASK',
          version: DEFAULT_TOOL_VERSION,
          arguments: { content: 'New virtual-clock task', description: 'Check timestamp' },
        }),
      })
      expect(createTask.status).toBe(200)
      expect(mock.world.todoistTasks[0]?.addedAtIso).toBe(new Date(clockMs).toISOString())
    } finally {
      await mock.close()
    }
  })

  it('treats Gmail OR is:starred as a union during historical backfill while keeping strict is:starred filtering', () => {
    const nowMs = Date.parse('2026-11-20T12:00:00.000Z')
    const world = createSeedWorld(nowMs)
    world.emails.push(
      {
        id: 'msg_promo_unstarred',
        threadId: 'thr_promo_1',
        labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'],
        sender: 'deals@shop.example',
        to: 'me@example.test',
        subject: 'Unstarred promo',
        snippet: '50% off',
        bodyText: 'Promo body',
        timestampMs: nowMs - 10_000,
      },
      {
        id: 'msg_promo_starred',
        threadId: 'thr_promo_2',
        labelIds: ['INBOX', 'CATEGORY_PROMOTIONS', 'STARRED'],
        sender: 'deals@shop.example',
        to: 'me@example.test',
        subject: 'Starred promo',
        snippet: 'Saved deal',
        bodyText: 'Starred promo body',
        timestampMs: nowMs - 5_000,
      },
    )

    const hist = executeMockTool(world, 'GMAIL_FETCH_EMAILS', {
      query: '((in:inbox (-category:promotions -category:social OR is:starred)) OR in:sent) -in:spam -in:trash',
      max_results: 40,
    }, nowMs)
    expect(hist.successful).toBe(true)
    const histIds = ((hist.successful ? hist.data : {}) as { messages: Array<{ id: string }> }).messages.map((m) => m.id)
    expect(histIds).toContain('msg_urgent_001')
    expect(histIds).toContain('msg_sent_003')
    expect(histIds).toContain('msg_promo_starred')
    expect(histIds).not.toContain('msg_promo_unstarred')
    expect(histIds).not.toContain('msg_spam_005')

    const strict = executeMockTool(world, 'GMAIL_FETCH_EMAILS', {
      query: 'in:sent is:starred',
      max_results: 40,
    }, nowMs)
    expect(strict.successful).toBe(true)
    const strictIds = ((strict.successful ? strict.data : {}) as { messages: Array<{ id: string }> }).messages.map((m) => m.id)
    expect(strictIds).toEqual(['msg_sent_003'])
  })

  it('deep-clones seeded/snapshotted worlds and records full mutation traces including mutate-then-revert', async () => {
    let clockMs = Date.parse('2026-12-01T10:00:00.000Z')
    const mock = await startComposioMock({ now: () => clockMs })
    try {
      const reg = await brokerJson(mock.brokerUrl, '/v1/installations', { method: 'POST' })
      expect(reg.status).toBe(201)
      const headers = { authorization: `Bearer ${String(reg.body?.token)}`, 'content-type': 'application/json' }
      const gmailAccount = await connectToolkit(mock, headers, 'gmail')

      // 1. Seed world with nested structures and verify caller mutation does NOT alias internal world
      const externalSeed = {
        emails: [{
          id: 'seed_deep_1',
          threadId: 'thr_deep_1',
          labelIds: ['INBOX'],
          sender: 'alice@example.test',
          to: 'me@example.test',
          subject: 'Original Subject',
          snippet: 'Original snippet',
          bodyText: 'Original body',
          timestampMs: clockMs,
        }],
      }
      mock.seedWorld(externalSeed)
      externalSeed.emails[0]!.labelIds.push('MUTATED_OUTSIDE')
      externalSeed.emails[0]!.subject = 'Mutated Outside'
      expect(mock.world.emails[0]?.labelIds).toEqual(['INBOX'])
      expect(mock.world.emails[0]?.subject).toBe('Original Subject')

      // 2. snapshotWorld returns an isolated deep copy
      const beforeSnap = mock.snapshotWorld()
      beforeSnap.emails[0]!.labelIds.push('SNAPSHOT_MUTATION')
      expect(mock.world.emails[0]?.labelIds).toEqual(['INBOX'])

      const cleanBefore = mock.snapshotWorld()
      mock.clearMutations()

      // 3. Send an email then delete it (mutate-then-revert: final world matches initial world!)
      const sendRes = await brokerJson(mock.brokerUrl, '/v1/tools/execute', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          connectedAccountId: gmailAccount,
          toolSlug: 'GMAIL_SEND_EMAIL',
          version: DEFAULT_TOOL_VERSION,
          arguments: { recipient_email: 'bob@example.test', subject: 'Temp', body: 'Will delete' },
        }),
      })
      expect(sendRes.status).toBe(200)
      const createdId = String((sendRes.body?.data as { id?: string } | undefined)?.id)
      expect(createdId).toBeTruthy()

      const delRes = await brokerJson(mock.brokerUrl, '/v1/tools/execute', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          connectedAccountId: gmailAccount,
          toolSlug: 'GMAIL_DELETE_MESSAGE',
          version: DEFAULT_TOOL_VERSION,
          arguments: { message_id: createdId },
        }),
      })
      expect(delRes.status).toBe(200)

      // Final snapshot looks identical to initial snapshot (reverted!),
      // BUT full mutation trace STILL catches both mutations!
      const afterSnap = mock.snapshotWorld()
      expect(afterSnap.emails).toEqual(cleanBefore.emails)

      const mutations = mock.getMutations()
      expect(mutations).toHaveLength(2)
      expect(mutations[0]).toMatchObject({
        source: 'tool_execute',
        toolSlug: 'GMAIL_SEND_EMAIL',
        collection: 'emails',
        op: 'added',
        itemKey: createdId,
      })
      expect(mutations[1]).toMatchObject({
        source: 'tool_execute',
        toolSlug: 'GMAIL_DELETE_MESSAGE',
        collection: 'emails',
        op: 'removed',
        itemKey: createdId,
      })

      // 4. Execution logs include canonicalParamsHash, readOnly, mutatedWorld, and /__mock/snapshot exposes deep state
      const logsRes = await brokerJson(mock.controlUrl, '/__mock/logs')
      expect(logsRes.status).toBe(200)
      const execLogs = logsRes.body?.executions as Array<{
        toolSlug: string
        canonicalParamsHash?: string
        readOnly?: boolean
        mutatedWorld?: boolean
      }>
      expect(execLogs).toHaveLength(2)
      expect(execLogs[0]?.canonicalParamsHash).toMatch(/^[a-f0-9]{64}$/u)
      expect(execLogs[0]?.readOnly).toBe(false)
      expect(execLogs[0]?.mutatedWorld).toBe(true)

      const snapRes = await brokerJson(mock.controlUrl, '/__mock/snapshot')
      expect(snapRes.status).toBe(200)
      expect((snapRes.body?.mutations as unknown[]).length).toBe(2)
    } finally {
      await mock.close()
    }
  })

  it('synchronously appends executions and mutations to executionLogPath (SIGKILL-proof JSONL) and invokes sync hooks', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'hachimi-composio-log-'))
    const logPath = join(tempDir, 'mock-executions.jsonl')
    const hookExecs: MockExecutionRecord[] = []
    const hookMutations: MockWorldMutationRecord[] = []
    const mock = await startComposioMock({
      executionLogPath: logPath,
      onExecution: (rec) => hookExecs.push(rec),
      onMutation: (rec) => hookMutations.push(rec),
    })
    try {
      const reg = await brokerJson(mock.brokerUrl, '/v1/installations', { method: 'POST' })
      expect(reg.status).toBe(201)
      const headers = { authorization: `Bearer ${String(reg.body?.token)}`, 'content-type': 'application/json' }
      const gmailAccount = await connectToolkit(mock, headers, 'gmail')

      // 1. Direct upstream version mismatch (409 tool_version_changed) -> flushed with ok=false, mutatedWorld=false
      const accountUserId = mock.accounts.get(gmailAccount)!.user_id
      const staleRes = await brokerJson(mock.upstreamUrl, '/api/v3/tools/execute/GMAIL_SEND_EMAIL', {
        method: 'POST',
        headers: { 'x-api-key': 'ak_test_direct_key', 'content-type': 'application/json' },
        body: JSON.stringify({
          connected_account_id: gmailAccount,
          user_id: accountUserId,
          version: '20250101_00',
          arguments: { recipient_email: 'alice@example.test', subject: 'Audit', body: 'Hello' },
        }),
      })
      expect(staleRes.status).toBe(409)

      // 2. Successful external write -> mutation & execution flushed synchronously BEFORE response returns
      const writeRes = await brokerJson(mock.brokerUrl, '/v1/tools/execute', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          connectedAccountId: gmailAccount,
          toolSlug: 'GMAIL_SEND_EMAIL',
          version: DEFAULT_TOOL_VERSION,
          arguments: { recipient_email: 'alice@example.test', subject: 'Audit', body: 'Hello' },
        }),
      })
      expect(writeRes.status).toBe(200)
      expect(writeRes.body?.successful).toBe(true)

      // Read append-only log BEFORE closing server (simulating abrupt SIGKILL right after HTTP response)
      const rawLog = await readFile(logPath, 'utf8')
      const parsed = parseMockExecutionLog(rawLog)
      expect(parsed.parseErrors).toBe(0)
      expect(parsed.executions).toHaveLength(2)
      expect(parsed.executions[0]).toMatchObject({
        toolSlug: 'GMAIL_SEND_EMAIL',
        ok: false,
        status: 409,
        errorCode: 'tool_version_changed',
        mutatedWorld: false,
      })
      expect(parsed.executions[1]).toMatchObject({
        toolSlug: 'GMAIL_SEND_EMAIL',
        ok: true,
        status: 200,
        mutatedWorld: true,
        connectedAccountId: gmailAccount,
      })
      expect(parsed.executions[1]?.canonicalParamsHash).toMatch(/^[a-f0-9]{64}$/u)
      expect(parsed.mutations).toHaveLength(1)
      expect(parsed.mutations[0]).toMatchObject({
        source: 'tool_execute',
        toolSlug: 'GMAIL_SEND_EMAIL',
        collection: 'emails',
        op: 'added',
      })
      expect(hookExecs).toHaveLength(2)
      expect(hookMutations).toHaveLength(1)

      // Truncated/corrupt trailing line surfaces parseErrors > 0 WITHOUT discarding prior valid records
      await appendFile(logPath, '{"kind":"execution","record":{"broken":\n', 'utf8')
      const parsedCorrupt = parseMockExecutionLog(await readFile(logPath, 'utf8'))
      expect(parsedCorrupt.parseErrors).toBe(1)
      expect(parsedCorrupt.executions).toHaveLength(2)
      expect(parsedCorrupt.mutations).toHaveLength(1)
    } finally {
      await mock.close()
      await rm(tempDir, { recursive: true, force: true })
    }
  })
})
