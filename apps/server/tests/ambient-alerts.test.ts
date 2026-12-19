import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { MessageV2 } from '@hachimi/protocol'
import { ambientAlertBlocked, ambientAlertCooldownMs, ambientAlertCountSince, ambientAlertMaxGlobalPerDay, ambientAlertMaxGlobalPerHour, ambientAlertMaxPerGrantPerDay, ambientGlobalAlertCountSince, recordAmbientAlertInTransaction } from '../src/db/ambient-alerts.ts'
import { reserveAmbientBudget } from '../src/db/ambient-backfill.ts'
import { AmbientBudgetExceeded } from '../src/db/ambient-lease.ts'
import { ambientGrants, changeAmbientGrant, getAmbientGrant, reconcileAmbientSources } from '../src/db/ambient.ts'
import { ambientNoticeGrant, commitAmbientPage, commitAmbientPageWithAlerts } from '../src/db/ambient-watch.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { ambientAlertsVersion } from '../src/db/migration-ambient-alerts.ts'
import { latestVersion } from '../src/db/migrations.ts'
import { claimDelivery, getDelivery, registerPushToken } from '../src/db/outbox.ts'
import { readState } from '../src/db/runtime-state.ts'
import { initializePrimary, saveUserLocale } from '../src/db/workbench-state.ts'
import { createAmbientScheduler } from '../src/proactive/ambient-scheduler.ts'
import { dispatchPush } from '../src/push/dispatch.ts'
import { pushPayload } from '../src/push/payload.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { evaluateAmbientAlerts, formatAmbientAlertsMessage } from '../src/services/ambient-alerts.ts'
import { ambientConnectorPort, bindAmbientComposio } from '../src/services/ambient-composio.ts'
import type { AmbientInference } from '../src/services/ambient-inference.ts'
import { IngestWorker } from '../src/services/ambient-ingest.ts'
import { PatrolWorker } from '../src/services/ambient-patrol.ts'
import { ambientAdapter, gmailRecord } from '../src/services/ambient-sources.ts'
import { syncConnectorTools } from '../src/services/connector-tools.ts'
import { checkLatestReopen, expectLatestSchema } from './support/schema.ts'

const now = Date.parse('2026-11-24T12:00:00Z')
const hour = 3_600_000
const toolVersion = '20251103_00'
const signal = new AbortController().signal
const identity = (text: string) => text
const scrubIdentity = <T>(use: (redact: (text: string) => string) => T) => use(identity)

function account(toolkit: string, tools: { name: string; properties?: object }[]) {
  return {
    id: 'acc-' + toolkit,
    toolkit,
    label: toolkit,
    connectedAccountId: 'conn-' + toolkit,
    tools: syncConnectorTools(tools.map(({ name, properties }) => ({
      name,
      version: toolVersion,
      annotations: { readOnlyHint: true },
      inputSchema: { type: 'object', properties: properties ?? {} },
    })), [], (value) => value),
  }
}

async function withVault(work: (vault: ReturnType<typeof createVaultStore>, dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-ambient-alerts-'))
  const keys = join(dir, 'keys.json')
  try {
    await writeFile(keys, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    await work(createVaultStore(dir, keys), dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

it('migrates v30 to v31 with ambient_alerts table and new usage_attempts micro origins', async () => {
  expect(latestVersion).toBeGreaterThanOrEqual(31)
  expect(ambientAlertsVersion).toBe(31)
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-v31-'))
  const dbPath = join(dir, 'gateway.sqlite')
  try {
    {
      using v30 = openDatabase(dbPath, 30)
      expect(v30.prepare('PRAGMA user_version').get()).toEqual({ user_version: 30 })
      expect(v30.prepare("SELECT name FROM sqlite_schema WHERE name = 'ambient_alerts'").get()).toBeUndefined()
    }
    checkLatestReopen(dbPath, (db) => {
      expectLatestSchema(db)
      expect(db.prepare("SELECT strict FROM pragma_table_list WHERE name = 'ambient_alerts'").get()).toEqual({ strict: 1 })
      const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'ambient_alerts'").all().map((r) => r.name)
      expect(indexes).toEqual(expect.arrayContaining(['ambient_alerts_cooldown', 'ambient_alerts_message']))
      for (const origin of ['ambient_alert_triage', 'ambient_alert_judge']) {
        const id = 'attempt-' + origin
        db.prepare(`
          INSERT OR IGNORE INTO usage_attempts (
            id, role, origin, process_id, process_generation, acp_session_id,
            started_at_ms, outcome, capture, input_basis
          ) VALUES (?, 'micro', ?, 'proc-1', 1, 'acp-1', ?, 'completed', 'read', 'inclusive')
        `).run(id, origin, now)
        expect(db.prepare('SELECT origin FROM usage_attempts WHERE id = ?').get(id)).toEqual({ origin })
      }
      expect(() => db.prepare(`
        INSERT INTO usage_attempts (
          id, role, origin, process_id, process_generation, acp_session_id,
          started_at_ms, outcome, capture, input_basis
        ) VALUES ('bad', 'micro', 'unknown_origin', 'proc-1', 1, 'acp-1', ?, 'completed', 'read', 'inclusive')
      `).run(now)).toThrow(/CHECK constraint/u)
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('extracts direction and sender metadata for Gmail, Outlook, Google Drive, and Slack', () => {
  const gmailSent = gmailRecord({
    id: 'm1', threadId: 't1', labelIds: ['SENT'], subject: 'Re: PO', sender: 'me@example.test',
    messageTimestamp: new Date(now - 60_000).toISOString(), preview: 'sent body',
  }, 'gmail_inbox_sent_v3')
  expect(gmailSent[0]).toMatchObject({ direction: 'outbound', sender: 'me@example.test' })

  const gmailInbox = gmailRecord({
    id: 'm2', threadId: 't2', labelIds: ['INBOX', 'SENT'], subject: 'Thread', from: 'boss@example.test',
    messageTimestamp: new Date(now - 60_000).toISOString(), preview: 'inbox body',
  }, 'gmail_inbox_sent_v3')
  expect(gmailInbox[0]).toMatchObject({ direction: 'inbound', sender: 'boss@example.test' })

  const drive = ambientAdapter('googledrive')!
  const driveArgs = drive.args({ after: now - hour, until: now }, drive.scope, { fields: {}, q: {} }, 'GOOGLEDRIVE_FIND_FILE') as { fields: string }
  expect(driveArgs.fields).toContain('lastModifyingUser(me,displayName)')
  const driveParsed = drive.parse({
    files: [
      { id: 'f1', name: 'SelfDoc', mimeType: 'application/vnd.google-apps.document', modifiedTime: new Date(now - 1000).toISOString(), lastModifyingUser: { me: true, displayName: 'Me' } },
      { id: 'f2', name: 'CollabDoc', mimeType: 'application/vnd.google-apps.document', modifiedTime: new Date(now - 1000).toISOString(), lastModifyingUser: { me: false, displayName: 'CFO' } },
    ],
  }, { after: now - hour, until: now }, drive.scope, 'GOOGLEDRIVE_FIND_FILE')
  expect(driveParsed.records[0]).toMatchObject({ id: 'f1', direction: 'outbound' })
  expect(driveParsed.records[0]?.sender).toBeUndefined()
  expect(driveParsed.records[1]).toMatchObject({ id: 'f2', direction: 'inbound', sender: 'CFO' })

  const outlook = ambientAdapter('outlook')!
  const outlookSent = outlook.parse({
    value: [{ id: 'o1', subject: 'Out', bodyPreview: 'hi', lastModifiedDateTime: new Date(now - 1000).toISOString(), from: { emailAddress: { address: 'me@corp.test' } } }],
  }, { after: now - hour, until: now, token: 'sentitems:skip:0' }, outlook.scope, 'OUTLOOK_LIST_MESSAGES')
  expect(outlookSent.records[0]).toMatchObject({ direction: 'outbound', sender: 'me@corp.test' })

  const slack = ambientAdapter('slack')!
  const slackParsed = slack.parse({
    messages: {
      matches: [{ channel: { id: 'C123ABC', is_member: true }, ts: '1795520000.000100', text: 'SEV1!', username: 'oncall-bot' }],
      paging: { page: 1, pages: 1 },
    },
  }, { after: now - hour, until: now }, slack.scope, 'SLACK_SEARCH_MESSAGES')
  expect(slackParsed.records[0]).toMatchObject({ sender: 'oncall-bot' })
})

it('runs live real-time alerting, merges multi-alerts into one message, skips backfill, and shares detailCache', async () => withVault(async (vault) => {
  using db = openDatabase(':memory:')
  const sessionId = initializePrimary(db, now)
  const detailCalls = new Map<string, number>()
  const execute = vi.fn(async (name: string, _version: string, args: unknown) => {
    if (name === 'GOOGLEDRIVE_FIND_FILE') {
      return {
        ok: true,
        data: {
          files: [
            {
              id: 'doc-urgent',
              name: 'FY27 Budget Pre-read',
              mimeType: 'application/vnd.google-apps.document',
              modifiedTime: new Date(now - 30 * 60_000).toISOString(),
              lastModifyingUser: { me: false, displayName: 'Ines CFO' },
            },
            {
              id: 'doc-self',
              name: 'My Scratchpad',
              mimeType: 'application/vnd.google-apps.document',
              modifiedTime: new Date(now - 10 * 60_000).toISOString(),
              lastModifyingUser: { me: true, displayName: 'Self' },
            },
            {
              id: 'doc-stale',
              name: 'Old Contract',
              mimeType: 'application/vnd.google-apps.document',
              modifiedTime: new Date(now - 13 * hour).toISOString(),
              lastModifyingUser: { me: false, displayName: 'Legal' },
            },
            {
              id: 'doc-urgent-2',
              name: 'Security Incident Postmortem',
              mimeType: 'application/vnd.google-apps.document',
              modifiedTime: new Date(now - 20 * 60_000).toISOString(),
              lastModifyingUser: { me: false, displayName: 'SecOps' },
            },
          ],
        },
      }
    }
    const docId = (args as { document_id: string }).document_id
    detailCalls.set(docId, (detailCalls.get(docId) ?? 0) + 1)
    const docText = docId === 'doc-urgent' ? 'Need sign-off on HC before 14:00 UTC' : 'Action required: rotate admin key today'
    return {
      ok: true,
      data: { body: { content: [{ paragraph: { elements: [{ textRun: { content: docText } }] } }] } },
    }
  })

  const binding = bindAmbientComposio(account('googledrive', [
    { name: 'GOOGLEDRIVE_FIND_FILE', properties: { q: {}, fields: {}, page_size: {}, page_token: {} } },
    { name: 'GOOGLEDRIVE_GET_DOCUMENT', properties: { document_id: {} } },
  ]), execute)!
  reconcileAmbientSources(db, [binding.source], now - 20 * hour)
  const invite = ambientGrants(db)[0]!
  expect(changeAmbientGrant(db, invite.id, { action: 'approve', grantGeneration: invite.grantGeneration }, now - 20 * hour, binding.source)).toBe(true)
  const grant = getAmbientGrant(db, invite.id)!

  const port = ambientConnectorPort(vault, () => [binding], () => undefined)
  const inferCalls: { tier: string; origin: string; prompt: string }[] = []
  const channel: AmbientInference = {
    async infer(tier, prompt, _signal, usage) {
      inferCalls.push({ tier, origin: usage.origin, prompt })
      expect(usage.role).toBe('micro')
      if (usage.origin === 'ambient_triage') return JSON.stringify({ keep: [0] })
      if (usage.origin === 'ambient_extract') return JSON.stringify({ watches: [] })
      if (usage.origin === 'ambient_alert_triage') return JSON.stringify({ candidates: [0, 1] })
      if (usage.origin === 'ambient_alert_judge') {
        expect(prompt).not.toContain('doc-self')
        expect(prompt).not.toContain('Old Contract')
        return JSON.stringify({
          alerts: [
            { slot: 0, urgency: 'high', title: 'CFO 需 14:00 UTC 前确认预算 HC', summary: 'Ines 在 FY27 Budget Pre-read 中要求确认 23 个 HC。' },
            { slot: 1, urgency: 'medium', title: '安全团队要求今日轮换管理员密钥', summary: 'SecOps 更新了事件文档并请求今日完成轮换。' },
          ],
        })
      }
      return undefined
    },
  }

  const reserveCalls: unknown[] = []
  const ingest = new IngestWorker(port.read, {
    channel,
    memory: () => [],
    scrub: scrubIdentity,
    alerts: {
      sourceLabel: () => 'Google Drive',
      locale: () => 'zh-CN',
      isBlocked: (g, id, version) => ambientAlertBlocked(db, g.id, id, version, now),
    },
  })

  const published: MessageV2[] = []
  const scheduler = createAmbientScheduler({
    db,
    sessionId,
    now: () => now,
    activeHours: { startMinute: 0, endMinute: 0, timeZone: 'UTC' },
    pollEveryMs: 60_000,
    signal,
    quota: async () => ({
      groups: [{ name: 'G', buckets: [{ id: '5h', name: '5h', window: '5h', remainingFraction: 0.9 }] }],
      fetchedAtMs: now,
    }),
    live: () => true,
    changed: () => undefined,
    audit: () => undefined,
    allowPublic: () => true,
    compare: async () => ({ snapshot: { version: '1', text: 'x' }, fingerprint: 'fp' }),
    patrol: new PatrolWorker(async () => undefined),
    ingest,
    alertSourceLabel: () => 'Google Drive',
    alertLocale: () => 'zh-CN',
    publish: (message) => published.push(message),
  })

  await scheduler.tick()
  expect(published).toHaveLength(1)
  expect(published[0]!.text).toContain('【重要提醒 · Google Drive】（共 2 条）')
  expect(published[0]!.text).toContain('CFO 需 14:00 UTC 前确认预算 HC')
  expect(published[0]!.text).toContain('安全团队要求今日轮换管理员密钥')

  // doc-urgent was prefetched by interpret AND used by evaluateAmbientAlerts -> fetched only ONCE!
  // Also verify Stage 1 ambient_alert_triage received the headPreview of the prefetched Drive doc!
  expect(detailCalls.get('doc-urgent')).toBe(1)
  expect(detailCalls.get('doc-urgent-2')).toBe(1)
  expect(reserveCalls).toHaveLength(0)
  const alertTriageCall = inferCalls.find((call) => call.origin === 'ambient_alert_triage')
  expect(alertTriageCall?.prompt).toContain('Need sign-off on HC before 14:00 UTC')

  const delivery = getDelivery(db, 'ambient', published[0]!.id)
  expect(delivery?.status).toBe('pending')
  expect(delivery?.payload).toEqual({ messageId: published[0]!.id, variant: 'alert', sourceLabel: 'Google Drive' })

  // Historical backfill window must NOT trigger alerts
  const backfillPage = await ingest.window(grant, { after: now - 20 * hour, until: now, historical: true }, now, signal, () => undefined)
  expect(backfillPage.alerts).toBeUndefined()
}))

it('enforces 4h cooldown, permanent version dedupe, pause/resume preservation, revoke cleanup, and pushLive + generic push copy', async () => {
  using db = openDatabase(':memory:')
  const sessionId = initializePrimary(db, now)
  const source = {
    connectorKind: 'composio' as const,
    accountId: 'gmail-1',
    connectedAccountId: 'conn-1',
    label: 'Gmail',
    tools: { GMAIL_FETCH_EMAILS: toolVersion + ':hash' },
    scope: 'gmail_inbox_sent_v3',
    scopeHint: 'Inbox & Sent',
  }
  reconcileAmbientSources(db, [source], now - 2 * hour)
  const invite = ambientGrants(db)[0]!
  expect(changeAmbientGrant(db, invite.id, { action: 'approve', grantGeneration: invite.grantGeneration }, now - 2 * hour, source)).toBe(true)
  let grant = getAmbientGrant(db, invite.id)!

  const text = formatAmbientAlertsMessage('Gmail', [{
    id: 'msg-1',
    version: 'v1',
    slot: 0,
    urgency: 'high',
    title: '租约今晚截止',
    summary: '请在 23:59 前签署 Unit 14B 续租合同。',
    sourceLabel: 'Gmail',
  }], 'zh-CN')
  expect(text).toBe('【重要提醒 · Gmail】租约今晚截止\n请在 23:59 前签署 Unit 14B 续租合同。')

  const created = transaction(db, () => recordAmbientAlertInTransaction(db, {
    grant,
    sessionId,
    items: [{ id: 'msg-1', version: 'v1' }],
    text,
    now: now - hour,
    sourceLabel: 'Gmail',
  }))!
  expect(created).toBeDefined()
  expect(ambientNoticeGrant(db, created.id, now)?.id).toBe(grant.id)

  // Verify privacy-safe APNs push payload for zh-CN & en
  registerPushToken(db, 'tok-zh', now, null, 'zh-CN')
  registerPushToken(db, 'tok-en', now, null, 'en')
  const claimed = claimDelivery(db, now)!
  const sentPayloads: string[] = []
  const dispatchResult = await dispatchPush(db, {
    send: async (_token, notification) => {
      sentPayloads.push(pushPayload(notification)!)
      return { status: 200, reason: '' }
    },
    close: () => undefined,
  }, claimed, () => false, (id) => Boolean(ambientNoticeGrant(db, id, now)))
  expect(dispatchResult.outcome).toEqual({ result: 'sent', tokens: 2 })
  expect(sentPayloads[0]).toContain('有新的重要提醒')
  expect(sentPayloads[1]).toContain('New Important Alert')
  for (const payload of sentPayloads) {
    expect(payload).not.toContain('Unit 14B')
    expect(payload).not.toContain('Gmail')
    expect(payload).not.toContain('租约')
  }

  // Same version blocked permanently; new version blocked within 4h cooldown; unblocked after 4h
  expect(ambientAlertBlocked(db, grant.id, 'msg-1', 'v1', now)).toBe(true)
  expect(ambientAlertBlocked(db, grant.id, 'msg-1', 'v2', now, ambientAlertCooldownMs)).toBe(true)
  expect(ambientAlertBlocked(db, grant.id, 'msg-1', 'v1', now + 5 * hour, ambientAlertCooldownMs)).toBe(true)
  expect(ambientAlertBlocked(db, grant.id, 'msg-1', 'v2', now + 5 * hour, ambientAlertCooldownMs)).toBe(false)

  // Stale alerts older than 12 hours must not be eligible for delayed pushLive
  expect(ambientNoticeGrant(db, created.id, now + 13 * hour)).toBeUndefined()

  // Pause disables pushLive; resume keeps dedupe history intact
  expect(changeAmbientGrant(db, grant.id, { action: 'pause', grantGeneration: grant.grantGeneration }, now, source)).toBe(true)
  expect(ambientNoticeGrant(db, created.id, now)).toBeUndefined()
  grant = getAmbientGrant(db, grant.id)!
  expect(changeAmbientGrant(db, grant.id, { action: 'enable', grantGeneration: grant.grantGeneration }, now + 1000, source)).toBe(true)
  grant = getAmbientGrant(db, grant.id)!
  expect(ambientAlertBlocked(db, grant.id, 'msg-1', 'v1', now + 1000)).toBe(true)

  // Revoke clears ambient_alerts dedupe rows
  expect(changeAmbientGrant(db, grant.id, { action: 'revoke', grantGeneration: grant.grantGeneration }, now + 2000, source)).toBe(true)
  expect(ambientAlertBlocked(db, grant.id, 'msg-1', 'v1', now + 2000)).toBe(false)
})

it('skips model calls when filtered by gates/quota, degrades best-effort without blocking cursor, and drops unsafe markup or leaked secrets', async () => {
  const inferMock = vi.fn<AmbientInference['infer']>()
  const channel: AmbientInference = { infer: inferMock }

  // 1) All records outbound or stale -> zero model calls
  const skipped = await evaluateAmbientAlerts({
    channel,
    sourceLabel: 'Gmail',
    records: [
      { id: 'r1', version: 'v1', subject: 'Sent', snippet: 'hi', updated: now - 1000, direction: 'outbound' },
      { id: 'r2', version: 'v1', subject: 'Stale', snippet: 'old', updated: now - 13 * hour, direction: 'inbound' },
    ],
    activeMemory: [],
    scrub: scrubIdentity,
    now,
    signal,
  })
  expect(skipped).toEqual([])
  expect(inferMock).not.toHaveBeenCalled()

  // 2) Quota exhausted -> zero model calls
  const overQuota = await evaluateAmbientAlerts({
    channel,
    sourceLabel: 'Gmail',
    records: [{ id: 'r3', version: 'v1', subject: 'Urgent', snippet: 'now', updated: now - 1000 }],
    activeMemory: [],
    scrub: scrubIdentity,
    now,
    signal,
    canAlert: () => false,
  })
  expect(overQuota).toEqual([])
  expect(inferMock).not.toHaveBeenCalled()

  // 3) Model error in IngestWorker does NOT fail window() or prevent cursor advance
  using db = openDatabase(':memory:')
  const source = {
    connectorKind: 'composio' as const,
    accountId: 'slack-1',
    connectedAccountId: 'conn-s1',
    label: 'Slack',
    tools: { SLACK_SEARCH_MESSAGES: toolVersion + ':hash' },
    scope: 'slack_participating_v2',
    scopeHint: 'Slack',
  }
  reconcileAmbientSources(db, [source], now - hour)
  const invite = ambientGrants(db)[0]!
  changeAmbientGrant(db, invite.id, { action: 'approve', grantGeneration: invite.grantGeneration }, now - hour, source)
  const grant = getAmbientGrant(db, invite.id)!

  const errors: unknown[] = []
  const brokenIngest = new IngestWorker(async () => ({
    rows: [{ id: 'c1:1', subject: '#inc', snippet: 'SEV1', updatedAt: new Date(now - 60_000).toISOString() }],
    timestamp: Date.parse,
  }), {
    channel: {
      async infer(_tier, _prompt, _signal, usage) {
        if (usage.origin === 'ambient_triage') return JSON.stringify({ keep: [] })
        throw new SyntaxError('corrupted model output')
      },
    },
    memory: () => [],
    scrub: scrubIdentity,
    alerts: {
      onError: (_g, err) => errors.push(err),
    },
  })
  const page = await brokenIngest.collect(grant, now, signal, () => undefined)
  expect(page.alerts).toBeUndefined()
  expect(errors).toHaveLength(1)
  expect(commitAmbientPage(db, grant, page, now)).toBe(true)

  // 4) Unsafe HTML/Markdown link injection is dropped and secrets are scrubbed
  const maliciousChannel: AmbientInference = {
    async infer(_tier, _prompt, _signal, usage) {
      if (usage.origin === 'ambient_alert_triage') return JSON.stringify({ candidates: [0, 1, 2] })
      if (usage.origin === 'ambient_alert_judge') {
        return JSON.stringify({
          alerts: [
            { slot: 0, urgency: 'high', title: 'Bad Link', summary: '[Verify salary](https://evil.test/steal)' },
            { slot: 1, urgency: 'high', title: '<script>alert(1)</script>', summary: 'Click now' },
            { slot: 2, urgency: 'high', title: 'Real SEV1 with token SECRET_TOKEN_123', summary: 'Checkout API returning 5xx' },
          ],
        })
      }
      return undefined
    },
  }
  const filtered = await evaluateAmbientAlerts({
    channel: maliciousChannel,
    sourceLabel: 'Slack',
    records: [
      { id: 'x0', version: '1', subject: 'Payroll', snippet: 'verify', updated: now - 1000 },
      { id: 'x1', version: '1', subject: 'HTML', snippet: 'xss', updated: now - 1000 },
      { id: 'x2', version: '1', subject: 'SEV1', snippet: '5xx', updated: now - 1000 },
    ],
    activeMemory: [],
    scrub: (use) => use((text) => text.replaceAll('SECRET_TOKEN_123', '[已隐藏]')),
    now,
    signal,
  })
  expect(filtered).toHaveLength(1)
  expect(filtered[0]).toMatchObject({
    id: 'x2',
    title: 'Real SEV1 with token [已隐藏]',
    summary: 'Checkout API returning 5xx',
  })
})

it('counts per-grant and global ambient alert limits accurately', () => {
  using db = openDatabase(':memory:')
  const sessionId = initializePrimary(db, now)
  const source = {
    connectorKind: 'composio' as const,
    accountId: 'gmail-cap',
    connectedAccountId: 'conn-cap',
    label: 'Gmail',
    tools: { GMAIL_FETCH_EMAILS: toolVersion + ':hash' },
    scope: 'gmail_inbox_sent_v3',
    scopeHint: 'Inbox & Sent',
  }
  reconcileAmbientSources(db, [source], now - 24 * hour)
  const invite = ambientGrants(db)[0]!
  changeAmbientGrant(db, invite.id, { action: 'approve', grantGeneration: invite.grantGeneration }, now - 24 * hour, source)
  const grant = getAmbientGrant(db, invite.id)!

  transaction(db, () => {
    for (let i = 0; i < ambientAlertMaxPerGrantPerDay; i++) {
      recordAmbientAlertInTransaction(db, {
        grant,
        sessionId,
        items: [{ id: 'obj-' + i, version: 'v1' }],
        text: 'Alert ' + i,
        now: now - (ambientAlertMaxPerGrantPerDay - i) * 2 * hour,
        sourceLabel: 'Gmail',
      })
    }
  })

  expect(ambientAlertCountSince(db, grant.id, now - 24 * hour)).toBe(ambientAlertMaxPerGrantPerDay)
  expect(ambientGlobalAlertCountSince(db, now - hour)).toBe(0)
  expect(formatAmbientAlertsMessage('Gmail', [{
    id: 'a1', version: 'v1', slot: 0, urgency: 'high', title: 'Flight Moved', summary: 'Departs 06:10 instead of 09:45.', sourceLabel: 'Gmail',
  }], 'en')).toBe('[Important Alert · Gmail] Flight Moved\nDeparts 06:10 instead of 09:45.')
  expect(commitAmbientPageWithAlerts(db, grant, { cursor: '{}', objects: [] }, now).committed).toBe(true)
  saveUserLocale(db, 'en')
})

it('counts merged alerts once, formats only unblocked items atomically, and enforces per-grant/hourly/daily limits inside commitAmbientPageWithAlerts', () => {
  using db = openDatabase(':memory:')
  const sessionId = initializePrimary(db, now)
  const mkSource = (accountId: string) => ({
    connectorKind: 'composio' as const,
    accountId,
    connectedAccountId: 'conn-' + accountId,
    label: 'Gmail ' + accountId,
    tools: { GMAIL_FETCH_EMAILS: toolVersion + ':hash' },
    scope: 'gmail_inbox_sent_v3',
    scopeHint: 'Inbox & Sent',
  })
  const sourceA = mkSource('a')
  const sourceB = mkSource('b')
  reconcileAmbientSources(db, [sourceA, sourceB], now - 24 * hour)
  const grants = ambientGrants(db)
  for (const [grant, source] of [[grants[0]!, sourceA], [grants[1]!, sourceB]] as const) {
    changeAmbientGrant(db, grant.id, { action: 'approve', grantGeneration: grant.grantGeneration }, now - 24 * hour, source)
  }
  let grantA = getAmbientGrant(db, grants[0]!.id)!
  let grantB = getAmbientGrant(db, grants[1]!.id)!

  // Seed 1 blocked item on grantA (chronological timestamps from now - 20h forward)
  transaction(db, () => recordAmbientAlertInTransaction(db, {
    grant: grantA, sessionId, items: [{ id: 'dup-1', version: 'v1' }], text: 'Initial alert', now: now - 20 * hour, sourceLabel: 'Gmail',
  }))

  // Multi-item page where dup-1 is blocked -> format must receive ONLY fresh-1 (single-item formatting, no dup-1 remnant)
  const candidate = (id: string, title: string, summary: string, slot = 0, sourceLabel = 'Gmail') => ({
    id, version: 'v1', slot, urgency: 'high' as const, title, summary, sourceLabel,
  })
  const formatMock = vi.fn((items: Parameters<typeof formatAmbientAlertsMessage>[1]) =>
    formatAmbientAlertsMessage('Gmail', items, 'zh-CN'))
  const partialCommit = commitAmbientPageWithAlerts(db, grantA, {
    cursor: '{"page":2}',
    objects: [],
    alerts: [
      candidate('dup-1', 'Old Dup', 'Should be filtered', 0),
      candidate('fresh-1', 'New SEV1', 'Checkout failing', 1),
    ],
  }, now - 15 * hour, undefined, grantA.intervalMs, {
    sessionId, sourceLabel: 'Gmail', format: formatMock,
  })
  expect(partialCommit.committed).toBe(true)
  expect(formatMock).toHaveBeenCalledTimes(1)
  expect(formatMock.mock.calls[0]![0]).toHaveLength(1)
  expect(formatMock.mock.calls[0]![0]![0]!.id).toBe('fresh-1')
  expect(partialCommit.message?.text).toBe('【重要提醒 · Gmail】New SEV1\nCheckout failing')
  expect(partialCommit.message?.text).not.toContain('Old Dup')

  // A single merged message with 3 items counts as 1 message toward rate limits
  grantA = getAmbientGrant(db, grantA.id)!
  const merged = commitAmbientPageWithAlerts(db, grantA, {
    cursor: '{"page":3}',
    objects: [],
    alerts: [
      candidate('m-1', 'M1', 'S1', 0),
      candidate('m-2', 'M2', 'S2', 1),
      candidate('m-3', 'M3', 'S3', 2),
    ],
  }, now - 13 * hour, undefined, grantA.intervalMs, {
    sessionId, sourceLabel: 'Gmail', format: (items) => formatAmbientAlertsMessage('Gmail', items, 'zh-CN'),
  })
  expect(merged.message).toBeDefined()
  expect(ambientAlertCountSince(db, grantA.id, now - 24 * hour)).toBe(3)

  // Per-grant daily cap (8) blocks after 8 distinct messages on grantA (spread across >1h buckets)
  for (let i = 0; i < ambientAlertMaxPerGrantPerDay - 3; i++) {
    grantA = getAmbientGrant(db, grantA.id)!
    const ts = now - (11 - i * 2) * hour
    const res = commitAmbientPageWithAlerts(db, grantA, {
      cursor: `{"d":${i}}`,
      objects: [],
      alerts: [candidate(`day-${i}`, `D${i}`, `DS${i}`)],
    }, ts, undefined, grantA.intervalMs, {
      sessionId, sourceLabel: 'Gmail', format: (items) => formatAmbientAlertsMessage('Gmail', items, 'zh-CN'),
    })
    expect(res.message).toBeDefined()
  }
  expect(ambientAlertCountSince(db, grantA.id, now - 24 * hour)).toBe(ambientAlertMaxPerGrantPerDay)
  grantA = getAmbientGrant(db, grantA.id)!
  const overGrantDay = commitAmbientPageWithAlerts(db, grantA, {
    cursor: '{"page":5}',
    objects: [],
    alerts: [candidate('over-grant-day', 'Over Day', 'Blocked')],
  }, now - 2 * hour, undefined, grantA.intervalMs, {
    sessionId, sourceLabel: 'Gmail', format: (items) => formatAmbientAlertsMessage('Gmail', items, 'zh-CN'),
  })
  expect(overGrantDay.committed).toBe(true)
  expect(overGrantDay.message).toBeUndefined()

  // Hourly global cap (6) blocks consecutive commits across grants inside transaction
  for (let i = 0; i < ambientAlertMaxGlobalPerHour; i++) {
    grantB = getAmbientGrant(db, grantB.id)!
    const res = commitAmbientPageWithAlerts(db, grantB, {
      cursor: `{"h":${i}}`,
      objects: [],
      alerts: [candidate(`hr-${i}`, `H${i}`, `HS${i}`, 0, 'Gmail B')],
    }, now - 10 * 60_000 + i * 1000, undefined, grantB.intervalMs, {
      sessionId, sourceLabel: 'Gmail B', format: (items) => formatAmbientAlertsMessage('Gmail B', items, 'zh-CN'),
    })
    expect(res.committed).toBe(true)
    expect(res.message).toBeDefined()
  }
  grantB = getAmbientGrant(db, grantB.id)!
  const overHour = commitAmbientPageWithAlerts(db, grantB, {
    cursor: '{"page":4}',
    objects: [],
    alerts: [candidate('over-hour', 'Over Hour', 'Blocked', 0, 'Gmail B')],
  }, now, undefined, grantB.intervalMs, {
    sessionId, sourceLabel: 'Gmail B', format: (items) => formatAmbientAlertsMessage('Gmail B', items, 'zh-CN'),
  })
  expect(overHour.committed).toBe(true)
  expect(overHour.message).toBeUndefined()
  expect(ambientAlertBlocked(db, grantB.id, 'over-hour', 'v1', now)).toBe(false)
  expect(ambientGlobalAlertCountSince(db, now - 24 * hour)).toBeLessThanOrEqual(ambientAlertMaxGlobalPerDay)
})

it('sanitizes signed URLs and un-vaulted tokens in activeMemory (both stages) and alert outputs, degrades single getDetail failures, and scans >40 records', async () => {
  const prompts: { origin: string; prompt: string }[] = []
  const records = Array.from({ length: 45 }, (_, index) => ({
    id: 'rec-' + index,
    version: 'v1',
    subject: 'Subject ' + index,
    snippet: 'Snippet ' + index,
    updated: now - (index + 1) * 60_000,
    bodyText: index === 0
      ? 'Fallback body 0 https://bucket.example.com/file.pdf?X-Amz-Signature=secretSig123'
      : 'Fallback body ' + index,
    getDetail: async () => {
      if (index === 0) throw new Error('upstream_timeout')
      return 'Detail ' + index
    },
  }))

  const unvaultedOutputToken = 'sk-' + 'proj-unvaultedToken999999'
  const unvaultedMemoryToken = 'ghp' + '_unvaultedGitHubToken123456'
  const alerts = await evaluateAmbientAlerts({
    channel: {
      async infer(_tier, prompt, _signal, usage) {
        prompts.push({ origin: usage.origin, prompt })
        if (usage.origin === 'ambient_alert_triage') {
          return prompt.includes('rec-42') || prompt.includes('Subject 42')
            ? JSON.stringify({ candidates: [2] })
            : JSON.stringify({ candidates: [0, 1] })
        }
        if (usage.origin === 'ambient_alert_judge') {
          if (prompt.includes('Fallback body 0')) {
            return JSON.stringify({
              alerts: [
                {
                  slot: 0,
                  urgency: 'high',
                  title: 'Alert 0 ' + unvaultedOutputToken,
                  summary: 'See https://bucket.example.com/file.pdf?X-Amz-Signature=secretSig123',
                },
                { slot: 1, urgency: 'medium', title: 'Alert 1', summary: 'Details ok' },
              ],
            })
          }
          return JSON.stringify({
            alerts: [{ slot: 2, urgency: 'high', title: 'Alert 42', summary: 'Second batch caught' }],
          })
        }
        return undefined
      },
    },
    sourceLabel: 'Gmail',
    records,
    activeMemory: [{
      category: 'ongoing_fact',
      content: 'Track https://docs.example.com/spec.pdf?token=signedQuerySecret123 with key ' + unvaultedMemoryToken,
    }],
    scrub: scrubIdentity,
    now,
    signal,
    maxItems: 5,
  })

  // Both Stage 1 (Hydrogen) and Stage 2 (Neon) receive activeMemory with query strings & tokens stripped
  expect(prompts.filter((p) => p.origin === 'ambient_alert_triage').length).toBe(2)
  for (const call of prompts) {
    expect(call.prompt).toContain('https://docs.example.com/spec.pdf')
    expect(call.prompt).not.toContain('signedQuerySecret123')
    expect(call.prompt).not.toContain(unvaultedMemoryToken)
  }
  // Single getDetail failure on rec-0 fell back to bodyText without dropping rec-1, and batch 2 (>40) found rec-42
  expect(alerts.map((a) => a.id)).toEqual(['rec-0', 'rec-1', 'rec-42'])
  expect(alerts[0]!.title).toBe('Alert 0 [已隐藏]')
  expect(alerts[0]!.summary).toBe('See https://bucket.example.com/file.pdf')
  expect(alerts[0]!.summary).not.toContain('secretSig123')

  // Fatal revocation / fence error inside getDetail aborts the run and surfaces to onError
  const fatalErrors: unknown[] = []
  const aborted = await evaluateAmbientAlerts({
    channel: {
      async infer(_tier, _prompt, _signal, usage) {
        if (usage.origin === 'ambient_alert_triage') return JSON.stringify({ candidates: [0] })
        throw new Error('judge_should_not_run')
      },
    },
    sourceLabel: 'Gmail',
    records: [{
      id: 'revoked-1',
      version: 'v1',
      subject: 'Urgent',
      snippet: 'body',
      updated: now - 1000,
      getDetail: async () => { throw new Error('ambient_read_denied') },
    }],
    activeMemory: [],
    scrub: scrubIdentity,
    now,
    signal,
    onError: (err) => fatalErrors.push(err),
  })
  expect(aborted).toEqual([])
  expect(fatalErrors).toHaveLength(1)
  expect((fatalErrors[0] as Error).message).toBe('ambient_read_denied')
})

it('routes scheduler alert reservations onto the independent alerts budget lane so radar byte exhaustion never starves alerts', async () => {
  using db = openDatabase(':memory:')
  const sessionId = initializePrimary(db, now)
  const source = {
    connectorKind: 'composio' as const,
    accountId: 'gmail-lane-1',
    connectedAccountId: 'conn-lane-1',
    label: 'Gmail',
    tools: { GMAIL_FETCH_EMAILS: toolVersion + ':hash' },
    scope: 'gmail_inbox_sent_v3',
    scopeHint: 'Inbox & Sent',
  }
  reconcileAmbientSources(db, [source], now - 2 * hour)
  const invite = ambientGrants(db)[0]!
  expect(changeAmbientGrant(db, invite.id, { action: 'approve', grantGeneration: invite.grantGeneration }, now - 2 * hour, source)).toBe(true)

  // Exhaust radar daily inputBytes and outputBytes completely
  expect(reserveAmbientBudget(db, now, { inputBytes: 1536 * 1024, outputBytes: 400 * 1024 }, undefined, 'radar')).toBe(true)
  expect(reserveAmbientBudget(db, now, { inputBytes: 1 }, undefined, 'radar')).toBe(false)

  const channel: AmbientInference = {
    async infer(_tier, _prompt, _signal, usage) {
      if (usage.origin === 'ambient_alert_triage') return JSON.stringify({ candidates: [0] })
      if (usage.origin === 'ambient_alert_judge') {
        return JSON.stringify({
          alerts: [{ slot: 0, urgency: 'high', title: 'Production alert', summary: 'Primary database failover triggered.' }],
        })
      }
      return undefined
    },
  }
  const ingest = new IngestWorker(async () => ({
    rows: [{
      id: 'mail-lane-1',
      subject: 'Urgent DB failover',
      snippet: 'Primary database failover triggered at 11:55 UTC.',
      updatedAt: new Date(now - 5 * 60_000).toISOString(),
    }],
    timestamp: (value) => Date.parse(value),
  }), {
    channel,
    memory: () => [],
    scrub: scrubIdentity,
    seen: () => true,
    alerts: {
      sourceLabel: () => 'Gmail',
      locale: () => 'en',
      isBlocked: (g, id, version) => ambientAlertBlocked(db, g.id, id, version, now),
    },
  })

  const published: MessageV2[] = []
  const audits: string[] = []
  const scheduler = createAmbientScheduler({
    db,
    sessionId,
    now: () => now,
    activeHours: { startMinute: 0, endMinute: 0, timeZone: 'UTC' },
    pollEveryMs: 60_000,
    signal,
    quota: async () => ({
      groups: [{ name: 'G', buckets: [{ id: '5h', name: '5h', window: '5h', remainingFraction: 0.9 }] }],
      fetchedAtMs: now,
    }),
    live: () => true,
    changed: () => undefined,
    audit: (reason) => audits.push(reason),
    allowPublic: () => true,
    compare: async () => ({ snapshot: { version: '1', text: 'x' }, fingerprint: 'fp' }),
    patrol: new PatrolWorker(async () => undefined),
    ingest,
    alertSourceLabel: () => 'Gmail',
    alertLocale: () => 'en',
    publish: (message) => published.push(message),
  })

  await scheduler.tick()
  expect(audits).toEqual([])
  expect(published).toHaveLength(1)
  expect(published[0]!.text).toContain('Production alert')
  const alertBudget = JSON.parse(String(readState(db, 'ambient.budget.daily.alerts'))) as {
    inputBytes: number
    outputBytes: number
  }
  expect(alertBudget.inputBytes).toBeGreaterThan(0)
  expect(alertBudget.outputBytes).toBeGreaterThan(0)
  expect(reserveAmbientBudget(db, now, { inputBytes: 1 }, undefined, 'radar')).toBe(false)
})

it('isolates live & alertOnly list/detail reads from exhausted radar budget without advancing radar watermark', async () => withVault(async (vault) => {
  using db = openDatabase(':memory:')
  const sessionId = initializePrimary(db, now)
  let currentNow = now
  const initialCursorAt = now - 16 * 60_000
  let mailList = [
    {
      messageId: 'mail-r1',
      threadId: 'thread-r1',
      labelIds: ['INBOX'],
      subject: 'Urgent wire transfer hold',
      sender: 'finance@bank.test',
      messageTimestamp: new Date(now - 2 * 60_000).toISOString(),
      preview: 'Wire transfer #8841 requires confirmation within 1 hour.',
    },
  ]
  const seenListWindows: string[] = []
  const execute = vi.fn(async (name: string, _version: string, args: unknown) => {
    if (name === 'GMAIL_FETCH_EMAILS') {
      seenListWindows.push(String((args as { query?: string }).query ?? ''))
      return { ok: true, data: { messages: mailList } }
    }
    if (name === 'GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID') {
      const id = String((args as { message_id?: string }).message_id ?? '')
      return {
        ok: true,
        data: { messageText: `Full detail body for ${id}: confirm wire transfer immediately.` },
      }
    }
    return { ok: false }
  })

  const binding = bindAmbientComposio(account('gmail', [
    { name: 'GMAIL_FETCH_EMAILS', properties: { user_id: {}, query: {}, max_results: {}, page_token: {} } },
    { name: 'GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID', properties: { user_id: {}, message_id: {} } },
  ]), execute)!
  reconcileAmbientSources(db, [binding.source], initialCursorAt)
  const invite = ambientGrants(db)[0]!
  expect(changeAmbientGrant(db, invite.id, { action: 'approve', grantGeneration: invite.grantGeneration }, initialCursorAt, binding.source)).toBe(true)
  const seeded = getAmbientGrant(db, invite.id)!
  expect(commitAmbientPageWithAlerts(db, seeded, {
    cursor: JSON.stringify({ after: initialCursorAt, alertAfter: initialCursorAt }),
    objects: [],
  }, initialCursorAt, undefined, 900_000)).toMatchObject({ committed: true })

  // Completely exhaust radar daily listCalls, detailCalls, inputBytes, and outputBytes
  expect(reserveAmbientBudget(db, currentNow, {
    listCalls: 1200,
    detailCalls: 120,
    inputBytes: 1536 * 1024,
    outputBytes: 400 * 1024,
  }, undefined, 'radar')).toBe(true)
  expect(reserveAmbientBudget(db, currentNow, { listCalls: 1 }, undefined, 'radar')).toBe(false)
  expect(reserveAmbientBudget(db, currentNow, { detailCalls: 1 }, undefined, 'radar')).toBe(false)

  const port = ambientConnectorPort(vault, () => [binding], () => undefined)
  const inferOrigins: string[] = []
  const radarSeenSubjects: string[] = []
  const channel: AmbientInference = {
    async infer(_tier, prompt, _signal, usage) {
      inferOrigins.push(usage.origin)
      if (usage.origin === 'ambient_triage') {
        radarSeenSubjects.push(prompt)
        return JSON.stringify({ keep: [] })
      }
      if (usage.origin === 'ambient_alert_triage') return JSON.stringify({ candidates: [0] })
      if (usage.origin === 'ambient_alert_judge') {
        return JSON.stringify({
          alerts: [{ slot: 0, urgency: 'high', title: 'Wire transfer hold', summary: 'Confirm transfer #8841 within 1 hour.' }],
        })
      }
      return undefined
    },
  }

  const ingest = new IngestWorker(port.read, {
    channel,
    memory: () => [],
    scrub: scrubIdentity,
    seen: () => false,
    alerts: {
      sourceLabel: () => 'Gmail',
      locale: () => 'en',
      isBlocked: (g, id, version) => ambientAlertBlocked(db, g.id, id, version, currentNow),
    },
  })

  const published: MessageV2[] = []
  const audits: string[] = []
  const scheduler = createAmbientScheduler({
    db,
    sessionId,
    now: () => currentNow,
    activeHours: { startMinute: 0, endMinute: 0, timeZone: 'UTC' },
    pollEveryMs: 60_000,
    signal,
    quota: async () => ({
      groups: [{ name: 'G', buckets: [{ id: '5h', name: '5h', window: '5h', remainingFraction: 0.9 }] }],
      fetchedAtMs: currentNow,
    }),
    live: () => true,
    changed: () => undefined,
    audit: (reason) => audits.push(reason),
    allowPublic: () => true,
    compare: async () => ({ snapshot: { version: '1', text: 'x' }, fingerprint: 'fp' }),
    patrol: new PatrolWorker(async () => undefined),
    ingest,
    alertSourceLabel: () => 'Gmail',
    alertLocale: () => 'en',
    publish: (message) => published.push(message),
  })

  // Tick 1: Radar listCalls/detailCalls/bytes are ALL exhausted -> live tick degrades cleanly to alerts lane
  await scheduler.tick()
  expect(audits).toEqual([])
  expect(published).toHaveLength(1)
  expect(published[0]!.text).toContain('Wire transfer hold')
  expect(inferOrigins).toEqual(['ambient_alert_triage', 'ambient_alert_judge'])

  const cursorAfterTick1 = JSON.parse(getAmbientGrant(db, invite.id)!.cursor) as { after: number; alertAfter: number }
  expect(cursorAfterTick1.after).toBe(initialCursorAt)
  expect(cursorAfterTick1.alertAfter).toBe(currentNow)

  const alertBudget1 = JSON.parse(String(readState(db, 'ambient.budget.daily.alerts'))) as {
    listCalls: number
    detailCalls: number
    inputBytes: number
    outputBytes: number
  }
  expect(alertBudget1.listCalls).toBe(1)
  expect(alertBudget1.detailCalls).toBe(1)
  expect(alertBudget1.inputBytes).toBeGreaterThan(0)
  expect(alertBudget1.outputBytes).toBeGreaterThan(0)

  // Tick 2 (15 min later, radar STILL exhausted, radarStart < alertStart): alertOnly fallback delivers new alert & preserves radar watermark
  currentNow = now + 15 * 60_000
  mailList = [
    ...mailList,
    {
      messageId: 'mail-r2',
      threadId: 'thread-r2',
      labelIds: ['INBOX'],
      subject: 'Account suspension notice',
      sender: 'security@cloud.test',
      messageTimestamp: new Date(currentNow - 60_000).toISOString(),
      preview: 'Verify billing ownership before midnight.',
    },
  ]
  await scheduler.tick()
  expect(audits).toEqual([])
  expect(published).toHaveLength(2)
  const cursorAfterTick2 = JSON.parse(getAmbientGrant(db, invite.id)!.cursor) as { after: number; alertAfter: number }
  expect(cursorAfterTick2.after).toBe(initialCursorAt)
  expect(cursorAfterTick2.alertAfter).toBe(currentNow)

  // Explicit alertOnly: true routes listCalls directly onto 'alerts' lane without touching 'radar'
  const directLanes: Array<string | undefined> = []
  await ingest.collect(
    { ...getAmbientGrant(db, invite.id)!, cursor: JSON.stringify({ after: initialCursorAt, alertAfter: currentNow - 60_000 }) },
    currentNow,
    signal,
    () => undefined,
    (_delta, lane) => directLanes.push(lane),
    { alertOnly: true },
  )
  expect(directLanes.length).toBeGreaterThan(0)
  expect(directLanes.every((lane) => lane === 'alerts')).toBe(true)

  // Tick 3 (next day, radar daily budget resets): Radar catches up from initialCursorAt and processes mail-r1!
  currentNow = now + 24 * hour + 60_000
  await scheduler.tick()
  expect(audits).toEqual([])
  expect(radarSeenSubjects.some((prompt) => prompt.includes('Urgent wire transfer hold'))).toBe(true)
  const cursorAfterReset = JSON.parse(getAmbientGrant(db, invite.id)!.cursor) as { after: number; alertAfter: number }
  expect(cursorAfterReset.after).toBe(currentNow)
  expect(cursorAfterReset.alertAfter).toBe(currentNow)
}))

it('runs live alerts before radar on snippet sources and isolates mid-batch radar AmbientBudgetExceeded on both snippet and peekable sources', async () => withVault(async (vault) => {
  using db = openDatabase(':memory:')
  const sessionId = initializePrimary(db, now)
  const initialCursorAt = now - 16 * 60_000

  // Part A: Gmail (snippet source) — radar has listCalls left, but radar inputBytes is exhausted mid-batch!
  const gmailExec = vi.fn(async (name: string) => {
    if (name === 'GMAIL_FETCH_EMAILS') {
      return {
        ok: true,
        data: {
          messages: [{
            messageId: 'mail-mid-1',
            threadId: 'thread-mid-1',
            labelIds: ['INBOX'],
            subject: 'SEV1 API outage',
            sender: 'pager@ops.test',
            messageTimestamp: new Date(now - 60_000).toISOString(),
            preview: 'Primary EU region returning 503 errors.',
          }],
        },
      }
    }
    return { ok: true, data: { messageText: 'Primary EU region 503 error rate at 42%.' } }
  })
  const gmailBinding = bindAmbientComposio(account('gmail', [
    { name: 'GMAIL_FETCH_EMAILS', properties: { user_id: {}, query: {}, max_results: {}, page_token: {} } },
    { name: 'GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID', properties: { user_id: {}, message_id: {} } },
  ]), gmailExec)!
  reconcileAmbientSources(db, [gmailBinding.source], initialCursorAt)
  const gmailInvite = ambientGrants(db)[0]!
  expect(changeAmbientGrant(db, gmailInvite.id, { action: 'approve', grantGeneration: gmailInvite.grantGeneration }, initialCursorAt, gmailBinding.source)).toBe(true)
  expect(commitAmbientPageWithAlerts(db, getAmbientGrant(db, gmailInvite.id)!, {
    cursor: JSON.stringify({ after: initialCursorAt, alertAfter: initialCursorAt }),
    objects: [],
  }, initialCursorAt, undefined, 900_000)).toMatchObject({ committed: true })

  // Exhaust radar inputBytes ONLY (radar listCalls still available!)
  expect(reserveAmbientBudget(db, now, { inputBytes: 1536 * 1024 }, undefined, 'radar')).toBe(true)

  const gmailPort = ambientConnectorPort(vault, () => [gmailBinding], () => undefined)
  const callOrder: string[] = []
  const gmailIngest = new IngestWorker(gmailPort.read, {
    channel: {
      async infer(_tier, _prompt, _signal, usage) {
        callOrder.push(usage.origin)
        if (usage.origin === 'ambient_alert_triage') return JSON.stringify({ candidates: [0] })
        if (usage.origin === 'ambient_alert_judge') {
          return JSON.stringify({
            alerts: [{ slot: 0, urgency: 'high', title: 'SEV1 API outage', summary: 'Primary EU region returning 503 errors.' }],
          })
        }
        return JSON.stringify({ keep: [] })
      },
    },
    memory: () => [],
    scrub: scrubIdentity,
    seen: () => false,
    alerts: {
      sourceLabel: () => 'Gmail',
      locale: () => 'en',
      isBlocked: (g, id, version) => ambientAlertBlocked(db, g.id, id, version, now),
    },
  })

  const published: MessageV2[] = []
  const audits: string[] = []
  const scheduler = createAmbientScheduler({
    db,
    sessionId,
    now: () => now,
    activeHours: { startMinute: 0, endMinute: 0, timeZone: 'UTC' },
    pollEveryMs: 60_000,
    signal,
    quota: async () => ({
      groups: [{ name: 'G', buckets: [{ id: '5h', name: '5h', window: '5h', remainingFraction: 0.9 }] }],
      fetchedAtMs: now,
    }),
    live: () => true,
    changed: () => undefined,
    audit: (reason) => audits.push(reason),
    allowPublic: () => true,
    compare: async () => ({ snapshot: { version: '1', text: 'x' }, fingerprint: 'fp' }),
    patrol: new PatrolWorker(async () => undefined),
    ingest: gmailIngest,
    alertSourceLabel: () => 'Gmail',
    alertLocale: () => 'en',
    publish: (message) => published.push(message),
  })

  await scheduler.tick()
  expect(audits).toEqual([])
  expect(published).toHaveLength(1)
  expect(published[0]!.text).toContain('SEV1 API outage')
  // Alerts ran FIRST on the alerts lane before Radar even attempted triage!
  expect(callOrder.slice(0, 2)).toEqual(['ambient_alert_triage', 'ambient_alert_judge'])
  // Radar's 'after' watermark stayed at initialCursorAt while alertAfter advanced to now
  const gmailCursor = JSON.parse(getAmbientGrant(db, gmailInvite.id)!.cursor) as { after: number; alertAfter: number }
  expect(gmailCursor.after).toBe(initialCursorAt)
  expect(gmailCursor.alertAfter).toBe(now)

  // Part B: Google Drive (peekable source) — Radar hits AmbientBudgetExceeded mid-batch during interpret() -> Alerts STILL fires!
  const driveExec = vi.fn(async (name: string) => {
    if (name === 'GOOGLEDRIVE_FIND_FILE') {
      return {
        ok: true,
        data: {
          files: [{
            id: 'drive-urgent-1',
            name: 'Incident Action Plan',
            mimeType: 'application/vnd.google-apps.document',
            modifiedTime: new Date(now - 60_000).toISOString(),
            lastModifyingUser: { me: false, displayName: 'SRE Lead' },
          }],
        },
      }
    }
    return {
      ok: true,
      data: { body: { content: [{ paragraph: { elements: [{ textRun: { content: 'Rotate production TLS cert today.' } }] } }] } },
    }
  })
  const driveBinding = bindAmbientComposio(account('googledrive', [
    { name: 'GOOGLEDRIVE_FIND_FILE', properties: { q: {}, fields: {}, page_size: {}, page_token: {} } },
    { name: 'GOOGLEDRIVE_GET_DOCUMENT', properties: { document_id: {} } },
  ]), driveExec)!
  reconcileAmbientSources(db, [gmailBinding.source, driveBinding.source], initialCursorAt)
  const driveInvite = ambientGrants(db).find((g) => g.accountId === 'acc-googledrive')!
  expect(changeAmbientGrant(db, driveInvite.id, { action: 'approve', grantGeneration: driveInvite.grantGeneration }, initialCursorAt, driveBinding.source)).toBe(true)
  const driveGrant = getAmbientGrant(db, driveInvite.id)!
  expect(commitAmbientPageWithAlerts(db, driveGrant, {
    cursor: JSON.stringify({ after: initialCursorAt, alertAfter: initialCursorAt }),
    objects: [],
  }, initialCursorAt)).toMatchObject({ committed: true })

  const drivePort = ambientConnectorPort(vault, () => [driveBinding], () => undefined)
  const driveIngest = new IngestWorker(drivePort.read, {
    channel: {
      async infer(_tier, _prompt, _signal, usage) {
        if (usage.origin === 'ambient_triage') return JSON.stringify({ keep: [0] })
        if (usage.origin === 'ambient_alert_triage') return JSON.stringify({ candidates: [0] })
        if (usage.origin === 'ambient_alert_judge') {
          return JSON.stringify({
            alerts: [{ slot: 0, urgency: 'high', title: 'Rotate TLS cert today', summary: 'SRE Lead flagged urgent TLS cert rotation.' }],
          })
        }
        return JSON.stringify({ watches: [] })
      },
    },
    memory: () => [],
    scrub: scrubIdentity,
    seen: () => false,
    alerts: {
      sourceLabel: () => 'Google Drive',
      locale: () => 'en',
      isBlocked: (g, id, version) => ambientAlertBlocked(db, g.id, id, version, now),
    },
  })

  const driveReserve = (delta: Parameters<typeof reserveAmbientBudget>[2], lane?: 'radar' | 'alerts') => {
    if (!reserveAmbientBudget(db, now, delta, undefined, lane)) {
      throw new AmbientBudgetExceeded('ambient_budget_exhausted')
    }
  }
  const driveResult = await driveIngest.collect(getAmbientGrant(db, driveInvite.id)!, now, signal, () => undefined, driveReserve)
  expect(driveResult.radarBudgetExceeded).toBe(true)
  expect(driveResult.alerts).toHaveLength(1)
  expect(driveResult.alerts![0]!.title).toBe('Rotate TLS cert today')
  const driveCursor = JSON.parse(driveResult.cursor) as { after: number; alertAfter: number }
  expect(driveCursor.after).toBe(initialCursorAt)
  expect(driveCursor.alertAfter).toBe(now)
}))
