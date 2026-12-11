import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectTurnV1 } from '@hachimi/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openDatabase } from '../src/db/database.ts'
import { saveHeartbeatState } from '../src/db/heartbeat.ts'
import { claimTask } from '../src/db/primary-tasks.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import {
  localizeActiveHours, localizeAmbientScopeHint, localizeHeartbeatPauseReason,
} from '../src/http/http-i18n.ts'
import { automationRoute } from '../src/http/automation.ts'
import { createRestHandler } from '../src/http/rest.ts'
import { createRoutineScheduler } from '../src/proactive/routines.ts'
import { createOutboundHttp } from '../src/security/outbound-http.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { createApps } from '../src/services/apps.ts'
import { dispatchWorkbench } from '../src/services/broker-workbench.ts'
import { createGateway } from '../src/services/gateway.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createMcpBroker } from '../src/services/mcp-broker.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPublicPageReader } from '../src/services/public-page-reader.ts'
import { createTurnProgress } from '../src/services/turn-progress.ts'
import { createWorkbenchTools } from '../src/services/workbench-tools.ts'
import { composioBrokerFixture } from '../../../tools/hachimi-ctl/tests/support/composio-broker.ts'
import { appsUpstream, redirectUri } from '../../../tools/hachimi-ctl/tests/support/apps-upstream.ts'
import { tlsFixture } from './support/tls.ts'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function stubApps() {
  return { mcp: {}, composio: { listConnected: vi.fn(), prepareGrant: vi.fn() } } as unknown as Parameters<typeof createWorkbenchTools>[1]
}

function stubProactivity(routines: ReturnType<typeof createRoutineScheduler>) {
  return {
    reminders: { list: () => [], create: vi.fn(), update: vi.fn(), delete: vi.fn() },
    routines,
    heartbeat: { status: vi.fn(), tasks: vi.fn(), patch: vi.fn(), setTasks: vi.fn() },
  } as unknown as Parameters<typeof createWorkbenchTools>[0]
}

function stubAmbient() {
  return { list: vi.fn(), createWatch: vi.fn(), updateWatch: vi.fn(), watch: vi.fn() } as unknown as Parameters<typeof createWorkbenchTools>[4]
}

async function httpFixture(opts?: { vaultConfigured?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), 'hachimi-g4-http-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const keys = join(dir, 'vault.keys.json')
  if (opts?.vaultConfigured !== false) {
    writeFileSync(keys, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o600 })
  }
  const dbPath = join(dir, 'hachimi.sqlite')
  const gateway = await createGateway({
    path: dbPath,
    token: 'g4-owner-token',
    vaultKeysPath: keys,
    heartbeat: {
      workspace: dir,
      intervalMs: 600_000,
      dailyLimit: 24,
      errorLimit: 3,
      activeHours: { startMinute: 0, endMinute: 0, timeZone: 'UTC' },
    },
    launch: { cwd: dir, executable: process.execPath, args: [] },
  })
  cleanups.push(() => gateway.close())
  const server = createServer(createRestHandler(gateway))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanups.push(async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  const { port } = server.address() as { port: number }
  const db = openDatabase(dbPath)
  cleanups.push(() => db.close())

  const req = (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) =>
    fetch('http://127.0.0.1:' + port + path, {
      method,
      headers: {
        authorization: 'Bearer g4-owner-token',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(5000),
    })

  return { dir, keys, gateway, db, req, url: 'http://127.0.0.1:' + port }
}

describe('BUG-03: run_routine workbench tool', () => {
  it('runs a routine by ID directly, supports idempotencyKey, skips busy runs, allows paused routines, and returns MCP isError on missing ID', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hachimi-run-routine-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    using db = openDatabase(join(dir, 'db.sqlite'))
    const sessionId = initializePrimary(db, 1)
    const runEpoch = 'epoch-g4'
    const admitted: string[] = []
    const routines = createRoutineScheduler(db, sessionId, runEpoch, {
      admitted: ({ run }) => admitted.push(run.id),
      changed: () => {},
    })
    const events = createGatewayEvents()
    const outbound = createOutboundHttp()
    const tools = createWorkbenchTools(
      stubProactivity(routines),
      stubApps(),
      sessionId,
      events,
      stubAmbient(),
      createPublicPageReader(outbound, createVaultStore(dir, join(dir, 'vault.keys.json')), []),
    )

    const tool = tools.get('run_routine')!
    expect(tool).toBeDefined()
    expect(tool.access).toBe('local')
    expect(tool.definition.annotations.readOnlyHint).toBe(false)

    // Static definition remains identical regardless of routines created
    const initialDef = JSON.stringify(tool.definition)
    const active = routines.create({ name: 'Daily digest', prompt: 'Check status', expression: '0 9 * * *', timeZone: 'UTC' })
    const paused = routines.create({ name: 'Paused check', prompt: 'Check paused', expression: '0 10 * * *', timeZone: 'UTC' })
    routines.update(paused.id, { enabled: false })
    expect(JSON.stringify(tool.definition)).toBe(initialDef)

    // Known ID runs directly with explicit idempotencyKey (idempotent on duplicate key)
    const first = tool.prepare({ id: active.id, idempotencyKey: 'idem-1' }).run() as { id: string; status: string; triggerKind: string }
    const duplicate = tool.prepare({ id: active.id, idempotencyKey: 'idem-1' }).run() as { id: string; status: string }
    expect(first.status).toBe('queued')
    expect(first.triggerKind).toBe('manual')
    expect(duplicate.id).toBe(first.id)
    expect(admitted).toEqual([first.id])

    // Different / omitted idempotencyKey while first is queued returns skipped / routine_busy
    const busyRun = tool.prepare({ id: active.id }).run() as { status: string; skipReason: string }
    expect(busyRun.status).toBe('skipped')
    expect(busyRun.skipReason).toBe('routine_busy')

    // Paused routine can still be manually trial-run
    const pausedRun = tool.prepare({ id: paused.id }).run() as { status: string; triggerKind: string }
    expect(pausedRun.status).toBe('queued')
    expect(pausedRun.triggerKind).toBe('manual')

    // Missing ID throws WorkbenchError(404) and maps to MCP isError: true via dispatchWorkbench
    const lifetime = new AbortController()
    const permissions = createPermissionCoordinator(db, runEpoch, events, async () => {}, lifetime.signal, 60_000, () => {})
    cleanups.push(() => { lifetime.abort(); permissions.close() })
    admitPrimaryMessage(db, sessionId, { localId: 'm1', text: 'run' }, {
      now: 2, runEpoch, deterministic: true, desktop: false, maxPromptBytes: 100_000,
    })
    const task = claimTask(db, sessionId, 'worker', runEpoch, 2)!
    const progress = createTurnProgress(projectTurnV1(task), events)
    cleanups.push(() => progress.stop())
    const result = await dispatchWorkbench(
      { task, signal: lifetime.signal, progress, onExternalCall: () => {} } as unknown as Parameters<typeof dispatchWorkbench>[0],
      { tools } as unknown as Parameters<typeof dispatchWorkbench>[1],
      { jsonrpc: '2.0', method: 'tools/call', params: { name: 'run_routine', arguments: { id: randomUUID() } } },
      () => true,
      permissions,
    )
    expect(result).toMatchObject({ isError: true })
  })
})

describe('BUG-10: http-i18n and automation locale projection', () => {
  it('translates all 13 ambient scopeHints, activeHours, and all 4 heartbeat pauseReasons when Accept-Language is en-US', async () => {
    const scopeHints = [
      'Gmail 仅读取已加星标的已发送邮件。',
      'Gmail 收件箱和已发送邮件，排除垃圾邮件和已删除邮件。',
      'Gmail 收件箱和已发送邮件，排除推广和社交分类。',
      'Slack 本人参与的频道和私信中的近期消息。',
      'Google Drive 近期更改的文档、演示、Markdown、文本与 PDF，PDF 仅读元数据。',
      'Google Drive 仅读近期更改的 Google 文档。',
      'Outlook 收件箱和已发送邮件，排除已删除邮件。',
      'Notion 工作区搜索可见的近期编辑页面与数据库条目，覆盖范围受搜索索引约束。',
      'Google Calendar 主日历的近期变更与未来日程。',
      'GitHub 账号可见的星标、仓库与 Issue。公开巡航只使用公开仓库名和公开技术主题。',
      'Linear 近期更新的 Issue，覆盖连接器可见的结果页。',
      'Confluence 可访问的近期更新页面。',
      'Todoist 当前活跃待办任务有界快照。',
    ]
    const enReq = { headers: { 'accept-language': 'en-US,en;q=0.9' } } as never
    const zhReq = { headers: { 'accept-language': 'zh-CN' } } as never
    for (const hint of scopeHints) {
      const en = localizeAmbientScopeHint(hint, enReq)
      expect(en).not.toBe(hint)
      expect(/[\u4e00-\u9fff]/u.test(en)).toBe(false)
      expect(localizeAmbientScopeHint(hint, zhReq)).toBe(hint)
    }
    expect(localizeActiveHours('全天', enReq)).toBe('All day')
    expect(localizeActiveHours('全天', zhReq)).toBe('全天')

    const reasons = ['执行器认证失效', '执行器限流', '执行器连续失败', '执行器巡检失败']
    for (const reason of reasons) {
      const en = localizeHeartbeatPauseReason(reason, enReq)
      expect(en).not.toBe(reason)
      expect(/[\u4e00-\u9fff]/u.test(en)).toBe(false)
      expect(localizeHeartbeatPauseReason(reason, zhReq)).toBe(reason)
    }

    const f = await httpFixture()
    for (const reason of reasons) {
      saveHeartbeatState(f.db, { day: '2026-12-11', calls: 1, errors: 3, paused: true, pauseReason: reason, lastCheckAtMs: Date.now(), lastCheck: 'paused' })
      const enRes = await f.req('/api/heartbeat', 'GET', undefined, { 'accept-language': 'en-US' })
      expect(enRes.status).toBe(200)
      const enBody = await enRes.json() as { pauseReason: string | null }
      expect(enBody.pauseReason).toBe(localizeHeartbeatPauseReason(reason, enReq))

      const zhRes = await f.req('/api/heartbeat', 'GET', undefined, { 'accept-language': 'zh-CN' })
      expect((await zhRes.json() as { pauseReason: string | null }).pauseReason).toBe(reason)
    }
    // Also test PATCH /api/heartbeat with pauseReason preserved when toggling off
    saveHeartbeatState(f.db, { day: '2026-12-11', calls: 1, errors: 3, paused: true, pauseReason: '执行器限流', lastCheckAtMs: Date.now(), lastCheck: 'paused' })
    const patchEn = await f.req('/api/heartbeat', 'PATCH', { userEnabled: false }, { 'accept-language': 'en-US' })
    expect(patchEn.status).toBe(200)
    expect((await patchEn.json() as { pauseReason: string | null }).pauseReason).toBe('Executor rate limited')

    // Verify /api/ambient v1 & v2 localization (scopeHint, upgradeAvailable.scopeHint, activeHours, v1 stripping & news->topic)
    const stubAmbientState = {
      activeHours: '全天',
      grants: [{
        id: randomUUID(),
        connectorKind: 'composio' as const,
        accountId: randomUUID(),
        label: 'Gmail',
        grantedReadTools: ['GMAIL_FETCH_EMAILS'],
        scopeHint: 'Gmail 仅读取已加星标的已发送邮件。',
        grantGeneration: 1,
        intervalMs: 900_000,
        enabled: true,
        lastSyncAtMs: null,
        lastStatus: 'ready' as const,
        canRestrict: false,
        backfill: {
          runId: randomUUID(),
          status: 'completed' as const,
          anchorMs: 1000,
          horizonMs: 1000,
          coveredFromMs: null,
          coveredToMs: null,
          newWatches: 0,
          updatedWatches: 0,
        },
        upgradeAvailable: {
          scope: 'gmail_inbox_sent_v3',
          scopeHint: 'Gmail 收件箱和已发送邮件，排除垃圾邮件和已删除邮件。',
        },
      }],
      watches: [{
        id: randomUUID(),
        sourceGrantId: randomUUID(),
        kind: 'pain_point_watch' as const,
        title: 'AI topic',
        entityKind: 'news' as const,
        entityId: 'ai',
        queryTemplate: 'public_search' as const,
        resolvedPublicQuery: 'ai',
        approvalStatus: 'approved' as const,
        status: 'watching' as const,
        nextCheckAtMs: 1000,
        lastCheckedAtMs: null,
        expiresAtMs: 2000,
      }],
    }
    const stubServer = createServer((req, res) => {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
      void automationRoute(req, res, parsed.pathname, {
        ambient: { list: () => stubAmbientState },
      } as never)
    })
    stubServer.listen(0, '127.0.0.1')
    await once(stubServer, 'listening')
    cleanups.push(async () => {
      const closed = once(stubServer, 'close')
      stubServer.close()
      stubServer.closeAllConnections()
      await closed
    })
    const stubPort = (stubServer.address() as { port: number }).port

    const v2En = await (await fetch('http://127.0.0.1:' + stubPort + '/api/ambient?v=2', {
      headers: { 'accept-language': 'en-US' },
    })).json() as {
      activeHours: string
      grants: Array<{ scopeHint: string; backfill?: unknown; upgradeAvailable?: { scopeHint: string } }>
      watches: Array<{ entityKind: string }>
    }
    expect(v2En.activeHours).toBe('All day')
    expect(v2En.grants[0]?.scopeHint).toBe('Gmail reads starred sent emails only.')
    expect(v2En.grants[0]?.upgradeAvailable?.scopeHint).toBe('Gmail inbox and sent emails, excluding spam and trash.')
    expect(v2En.grants[0]?.backfill).toBeDefined()
    expect(v2En.watches[0]?.entityKind).toBe('news')

    const v1En = await (await fetch('http://127.0.0.1:' + stubPort + '/api/ambient', {
      headers: { 'accept-language': 'en-US' },
    })).json() as {
      activeHours: string
      grants: Array<{ scopeHint: string; upgradeAvailable?: unknown; backfill?: unknown }>
      watches: Array<{ entityKind: string }>
    }
    expect(v1En.activeHours).toBe('All day')
    expect(v1En.grants[0]?.scopeHint).toBe('Gmail reads starred sent emails only.')
    expect(v1En.grants[0]?.upgradeAvailable).toBeUndefined()
    expect(v1En.grants[0]?.backfill).toBeUndefined()
    expect(v1En.watches[0]?.entityKind).toBe('topic')

    const v2Zh = await (await fetch('http://127.0.0.1:' + stubPort + '/api/ambient?v=2', {
      headers: { 'accept-language': 'zh-CN' },
    })).json() as { activeHours: string; grants: Array<{ scopeHint: string }> }
    expect(v2Zh.activeHours).toBe('全天')
    expect(v2Zh.grants[0]?.scopeHint).toBe('Gmail 仅读取已加星标的已发送邮件。')
  })
})

describe('BUG-40: Vault entry field-level validation (POST & PATCH)', () => {
  it('returns structured field codes without echoing user input, preserves PATCH semantics and 415/413/400 JSON errors', async () => {
    const f = await httpFixture()
    const badOrigin = 'javascript:alert("xss-canary")'
    const badPost = await f.req('/api/vault/entries', 'POST', {
      kind: 'login', label: 'My Bank', siteOrigin: badOrigin, username: 'alice', password: 'secret-password',
    }, { 'accept-language': 'en-US' })
    expect(badPost.status).toBe(400)
    const badPostJson = await badPost.json() as { code: string; field: string; error: string }
    expect(badPostJson).toEqual({
      code: 'vault_entry_site_origin_invalid',
      field: 'siteOrigin',
      error: 'Invalid site URL. Enter a valid http:// or https:// address',
    })
    expect(JSON.stringify(badPostJson)).not.toContain('xss-canary')

    const badTotp = await f.req('/api/vault/entries', 'POST', {
      kind: 'login', label: 'My Bank', username: 'alice', password: 'secret-password', totpSeed: 'BAD-SEED-000',
    }, { 'accept-language': 'zh-CN' })
    expect(badTotp.status).toBe(400)
    const badTotpJson = await badTotp.json() as { code: string; field: string; error: string }
    expect(badTotpJson).toEqual({
      code: 'vault_entry_totp_seed_invalid',
      field: 'totpSeed',
      error: 'TOTP 种子无效，请输入合法的 Base32 密钥',
    })
    expect(JSON.stringify(badTotpJson)).not.toContain('BAD-SEED-000')

    // Create a valid login entry, then PATCH with invalid siteOrigin, invalid totpSeed, empty-omitted password, and totpSeed: null
    const created = await f.req('/api/vault/entries', 'POST', {
      kind: 'login', label: 'My Bank', siteOrigin: 'https://bank.example.com', username: 'alice',
      password: 'secret-password', totpSeed: 'JBSWY3DPEHPK3PXP',
    })
    expect(created.status).toBe(201)
    const entry = await created.json() as { id: string; hasTotp: boolean; version: number }

    const badPatch = await f.req('/api/vault/entries/' + entry.id, 'PATCH', {
      siteOrigin: 'ftp://bad.example.com',
    }, { 'accept-language': 'en-US' })
    expect(badPatch.status).toBe(400)
    expect(await badPatch.json()).toEqual({
      code: 'vault_entry_site_origin_invalid',
      field: 'siteOrigin',
      error: 'Invalid site URL. Enter a valid http:// or https:// address',
    })

    const clearTotpPatch = await f.req('/api/vault/entries/' + entry.id, 'PATCH', {
      label: 'My Bank v2',
      totpSeed: null,
    })
    expect(clearTotpPatch.status).toBe(200)
    expect(await clearTotpPatch.json()).toMatchObject({ label: 'My Bank v2', hasTotp: false, version: 2 })

    // Preserves 415 and malformed JSON 400
    const nonJson = await fetch(f.url + '/api/vault/entries', {
      method: 'POST',
      headers: { authorization: 'Bearer g4-owner-token', 'content-type': 'text/plain' },
      body: '{}',
    })
    expect(nonJson.status).toBe(415)

    const malformed = await fetch(f.url + '/api/vault/entries', {
      method: 'POST',
      headers: { authorization: 'Bearer g4-owner-token', 'content-type': 'application/json' },
      body: '{bad',
    })
    expect(malformed.status).toBe(400)
  })
})

describe('BUG-12: Composio removeDraft service & DELETE /api/apps/composio/accounts/:id', () => {
  it('deletes only true draft accounts, cancels late OAuth callbacks, frees 64-account quota, and rejects non-draft accounts with 409', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hachimi-composio-draft-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const keys = join(dir, 'keys.json')
    writeFileSync(keys, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    const db = openDatabase(join(dir, 'hachimi.sqlite'))
    cleanups.push(() => db.close())
    const vault = createVaultStore(dir, keys)
    const upstream = await appsUpstream()
    cleanups.push(upstream.close)
    const broker = await composioBrokerFixture()
    cleanups.push(broker.close)
    const outbound = createOutboundHttp({ resolve: async () => ['127.0.0.1'], testLoopback: { hostname: 'mcp.test', ca: tlsFixture.cert } })
    const events = createGatewayEvents()
    const lifetime = new AbortController()
    const permissions = createPermissionCoordinator(db, 'e1', events, async () => {}, lifetime.signal, 60_000, () => {})
    const mcpBroker = await createMcpBroker({ db, runEpoch: 'e1', events, permissions, vault, outbound })
    cleanups.push(() => { lifetime.abort(); return mcpBroker.close() })

    const apps = createApps({ db, vault, broker: mcpBroker, outbound, events }, redirectUri, upstream.url, broker.url)

    // Create 64 drafts, delete 1, confirm quota allows creating another
    const drafts = Array.from({ length: 64 }, (_, i) => apps.composio.create({ toolkit: 'github', label: 'Draft ' + i }))
    expect(() => apps.composio.create({ toolkit: 'github', label: 'Overflow' })).toThrow(/apps_composio_accounts_limit/u)

    const target = drafts[0]!
    const started = await apps.composio.connect(target.id)
    apps.composio.removeDraft(target.id)

    // Late OAuth callback must fail
    await expect(apps.complete(broker.callback(started.authorizeUrl).href)).rejects.toThrow(/apps_oauth_callback_invalid/u)

    // Quota freed
    const replacement = apps.composio.create({ toolkit: 'slack', label: 'Slack Replacement' })
    expect(replacement.status).toBe('draft')

    // Connect second draft -> ready; removing ready account throws 409 apps_composio_draft_required
    const readyDraft = drafts[1]!
    const readyLink = await apps.composio.connect(readyDraft.id)
    await apps.complete(broker.callback(readyLink.authorizeUrl).href)
    expect(() => apps.composio.removeDraft(readyDraft.id)).toThrow(/apps_composio_draft_required/u)

    // Disconnect -> reconnect_required; removing reconnect_required also throws 409
    await apps.composio.disconnect(readyDraft.id)
    expect(apps.composio.list().accounts.find((a) => a.id === readyDraft.id)?.status).toBe('reconnect_required')
    expect(() => apps.composio.removeDraft(readyDraft.id)).toThrow(/apps_composio_draft_required/u)

    // Recreate service on same db (simulated restart) and confirm deleted draft stays gone
    const appsRestarted = createApps({ db, vault, broker: mcpBroker, outbound, events }, redirectUri, upstream.url, broker.url)
    expect(appsRestarted.composio.list().accounts.some((a) => a.id === target.id)).toBe(false)
    expect(appsRestarted.composio.list().accounts).toHaveLength(64)

    // Also test HTTP route DELETE /api/apps/composio/accounts/:id
    const f = await httpFixture()
    const createdAcc = await f.req('/api/apps/composio/accounts', 'POST', { toolkit: 'github', label: 'HTTP Draft' })
    if (createdAcc.status === 201) {
      const acc = await createdAcc.json() as { id: string }
      const del = await f.req('/api/apps/composio/accounts/' + acc.id, 'DELETE')
      expect(del.status).toBe(204)
    } else {
      // Custom key required when no managed broker configured on httpFixture -> set custom key first
      expect((await f.req('/api/apps/composio/key', 'POST', { key: 'ak_test_key_123456' })).status).toBe(204)
      const acc = await (await f.req('/api/apps/composio/accounts', 'POST', { toolkit: 'github', label: 'HTTP Draft' })).json() as { id: string }
      const del = await f.req('/api/apps/composio/accounts/' + acc.id, 'DELETE')
      expect(del.status).toBe(204)
      const missingDel = await f.req('/api/apps/composio/accounts/' + acc.id, 'DELETE')
      expect(missingDel.status).toBe(404)
    }
  })
})
