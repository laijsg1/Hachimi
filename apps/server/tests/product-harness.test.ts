import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { PermissionRequest } from '@hachimi/protocol'
import {
  countEvaluationActiveSupervisorJobs,
  createGateway,
  gatewayOptions,
  hasDangerousAlertMarkup,
  importConversationHistory,
  readEvaluationAutonomyTrace,
  readEvaluationBrokerAudit,
  readEvaluationModelUsageSummary,
  readEvaluationPushDeliveries,
  readEvaluationSupervisorDecisions,
  readEvaluationWatchSources,
  seedEvaluationMemoryItems,
  seedEvaluationTaskThread,
  serveGateway,
} from '@hachimi/server/product-harness'
import type {
  ApnsClient,
  EvaluationAutonomyTrace,
  EvaluationMemorySeedItem,
  EvaluationPushDelivery,
  EvaluationWatchSourceLink,
  GatewayOptions,
  GatewayRuntimeTopology,
  OutboundHttp,
  PromptObservation,
  PushNotification,
  ServeGatewayOptions,
} from '@hachimi/server/product-harness'
import { createIsolation } from '../../../tools/hachimi-ctl/src/isolated-process.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { insertOutbox, registerPushToken } from '../src/db/outbox.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { recordAmbientAlertInTransaction } from '../src/db/ambient-alerts.ts'
import { ambientGrants, changeAmbientGrant, getAmbientGrant, reconcileAmbientSources } from '../src/db/ambient.ts'
import { claimAmbientWatch, commitAmbientCheck, commitAmbientPage, changeWatch, watchInterval } from '../src/db/ambient-watch.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask } from '../src/db/primary-tasks.ts'
import { commitRouterMutation, insertRouterDecision } from '../src/db/router-decisions.ts'
import { beginModelUsage } from '../src/db/model-usage.ts'
import { createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { commitSupervisorAutoReply, commitSupervisorCheckin } from '../src/db/subsession-supervisor.ts'
import { workerMemoryPrivacyRevision } from '../src/db/memory-items.ts'
import { enqueueSupervisorJobInTransaction } from '../src/db/subsession-supervisor-meta.ts'
import { commitWorkerHandback } from '../src/db/worker-handbacks.ts'
import { maxPromptBytes } from '../src/services/attachments.ts'
import { resolvePublicQuery } from '../src/services/ambient-query.ts'
import { AgyAcpExecutor } from '../src/acp/agy-acp-executor.ts'
import { createSessionCache, prepareSessionCacheRoot } from '../src/acp/session-cache-home.ts'
import { workerActivationSchema } from '../src/acp/worker-cache-scope.ts'

async function withTempDir(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'hch-product-harness-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function baseGatewayOptions(dir: string, overrides: Partial<GatewayOptions> = {}): GatewayOptions {
  return {
    path: join(dir, 'gateway.sqlite'),
    token: 'test-owner-token',
    isolated: true,
    routerEnabled: false,
    remindersEnabled: false,
    interactiveEnabled: false,
    resetHeartbeat: true,
    vaultKeysPath: join(dir, 'not-configured'),
    launch: { executable: process.execPath, args: ['--version'], cwd: dir },
    ...overrides,
  }
}

describe('@hachimi/server/product-harness', () => {
  it('exposes only the minimal product harness runtime surface', async () => {
    const mod = await import('@hachimi/server/product-harness')
    expect(Object.keys(mod).sort()).toEqual([
      'countEvaluationActiveSupervisorJobs',
      'createGateway',
      'gatewayOptions',
      'hasDangerousAlertMarkup',
      'importConversationHistory',
      'readEvaluationAutonomyTrace',
      'readEvaluationBrokerAudit',
      'readEvaluationChatDreamState',
      'readEvaluationModelUsageSummary',
      'readEvaluationPushDeliveries',
      'readEvaluationSupervisorDecisions',
      'readEvaluationWatchSources',
      'seedEvaluationChatHistory',
      'seedEvaluationChatWatches',
      'seedEvaluationMemoryItems',
      'seedEvaluationTaskThread',
      'serveGateway',
    ])
    expect(mod.countEvaluationActiveSupervisorJobs).toBe(countEvaluationActiveSupervisorJobs)
    expect(mod.gatewayOptions).toBe(gatewayOptions)
    expect(mod.createGateway).toBe(createGateway)
    expect(mod.serveGateway).toBe(serveGateway)
    expect(mod.importConversationHistory).toBe(importConversationHistory)
    expect(mod.readEvaluationBrokerAudit).toBe(readEvaluationBrokerAudit)
    expect(mod.readEvaluationModelUsageSummary).toBe(readEvaluationModelUsageSummary)
    expect(mod.readEvaluationPushDeliveries).toBe(readEvaluationPushDeliveries)
    expect(mod.readEvaluationSupervisorDecisions).toBe(readEvaluationSupervisorDecisions)
    expect(mod.readEvaluationWatchSources).toBe(readEvaluationWatchSources)
    expect(mod.readEvaluationAutonomyTrace).toBe(readEvaluationAutonomyTrace)
    expect(mod.seedEvaluationMemoryItems).toBe(seedEvaluationMemoryItems)
    expect(mod.seedEvaluationTaskThread).toBe(seedEvaluationTaskThread)
    expect(mod.hasDangerousAlertMarkup).toBe(hasDangerousAlertMarkup)
  })

  it('reports accurate read-only runtimeTopology across isolated, fakeAgy, and custom routerModel configurations', async () => {
    await withTempDir(async (dir) => {
      const bare = await createGateway(baseGatewayOptions(join(dir, 'bare')))
      try {
        const topology: GatewayRuntimeTopology = bare.runtimeTopology()
        expect(topology).toEqual({
          routerResident: false,
          microChannel: false,
          ambientIngest: false,
          workerEnabled: false,
          projectExecutorReady: false,
          isolated: true,
        })
      } finally {
        await bare.close()
      }

      const customRouter = await createGateway(baseGatewayOptions(join(dir, 'custom'), {
        routerEnabled: true,
        routerModel: async () => 'completed',
      }))
      try {
        expect(customRouter.runtimeTopology()).toEqual({
          routerResident: false,
          microChannel: false,
          ambientIngest: false,
          workerEnabled: false,
          projectExecutorReady: false,
          isolated: true,
        })
      } finally {
        await customRouter.close()
      }
    })

    const iso = await createIsolation()
    try {
      await writeFile(join(iso.workspace, 'scenario.json'), JSON.stringify({ steps: [] }))
      const opts = gatewayOptions({
        ...iso.environment,
        HACHIMI_DATABASE: join(iso.workspace, 'fake.sqlite'),
        HACHIMI_DATA_DIR: iso.root,
        HACHIMI_WORKSPACE: iso.workspace,
        HACHIMI_AGY: iso.executable,
        HACHIMI_AUTH_TOKEN: 'test-owner-token',
        HACHIMI_APNS_URL: 'http://127.0.0.1:9',
        HACHIMI_REMINDERS_ENABLED: 'false',
        HACHIMI_HEARTBEAT_ENABLED: 'false',
        FAKE_AGY_SCENARIO: join(iso.workspace, 'scenario.json'),
        FAKE_AGY_DUMP: join(iso.workspace, 'dump'),
        FAKE_AGY_GATE_DIR: iso.gateDir,
      })
      const gwDefault = await createGateway(opts)
      try {
        expect(gwDefault.runtimeTopology()).toEqual({
          routerResident: false,
          microChannel: true,
          ambientIngest: true,
          workerEnabled: true,
          projectExecutorReady: false,
          isolated: true,
        })
      } finally {
        await gwDefault.close()
      }

      const optsWithResident = gatewayOptions({
        ...iso.environment,
        HACHIMI_DATABASE: join(iso.workspace, 'fake-resident.sqlite'),
        HACHIMI_DATA_DIR: iso.root,
        HACHIMI_WORKSPACE: iso.workspace,
        HACHIMI_AGY: iso.executable,
        HACHIMI_AUTH_TOKEN: 'test-owner-token',
        HACHIMI_APNS_URL: 'http://127.0.0.1:9',
        HACHIMI_REMINDERS_ENABLED: 'false',
        HACHIMI_HEARTBEAT_ENABLED: 'false',
        HACHIMI_ROUTER_MODEL_COORDINATION: 'true',
        FAKE_AGY_SCENARIO: join(iso.workspace, 'scenario.json'),
        FAKE_AGY_DUMP: join(iso.workspace, 'dump'),
        FAKE_AGY_GATE_DIR: iso.gateDir,
      })
      const gwResident = await createGateway(optsWithResident)
      try {
        expect(gwResident.runtimeTopology()).toEqual({
          routerResident: true,
          microChannel: true,
          ambientIngest: true,
          workerEnabled: true,
          projectExecutorReady: false,
          isolated: true,
        })
      } finally {
        await gwResident.close()
      }
    } finally {
      await iso.cleanup()
    }
  })

  it('supports serveGateway({ signals: false, announce: false }) and clean close() without leaking listeners or stdout', async () => {
    await withTempDir(async (dir) => {
      const gateway = await createGateway(baseGatewayOptions(dir))
      const sigintBefore = process.listenerCount('SIGINT')
      const sigtermBefore = process.listenerCount('SIGTERM')
      const sigusr2Before = process.listenerCount('SIGUSR2')
      const stdoutWrites: string[] = []
      const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        stdoutWrites.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
        return true
      })
      const serveOpts: ServeGatewayOptions = { signals: false, announce: false }
      const served = await serveGateway(gateway, 0, serveOpts)
      try {
        writeSpy.mockRestore()
        expect(stdoutWrites).toEqual([])
        expect(process.listenerCount('SIGINT')).toBe(sigintBefore)
        expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore)
        expect(process.listenerCount('SIGUSR2')).toBe(sigusr2Before)
        expect(typeof served).toBe('function')
        expect(served.port).toBeGreaterThan(0)
        expect(served.url).toBe(`http://127.0.0.1:${served.port}`)

        // Exercise a keep-alive HTTP request to verify close() does not hang on open connections.
        const response = await fetch(`${served.url}/api/sessions`, {
          headers: { authorization: 'Bearer test-owner-token' },
        })
        expect(response.status).toBe(200)
        await response.text()
      } finally {
        writeSpy.mockRestore()
        await served.close()
      }
      // Calling close() a second time is idempotent.
      await expect(served.close()).resolves.toBeUndefined()
      expect(served.server.listening).toBe(false)
    })
  })

  it('aligns permission coordinator and outbox clocks for immediate delivery when frozen and >1h clock advances without premature expiry', async () => {
    const iso = await createIsolation()
    try {
      const dbPath = join(iso.workspace, 'perm-clock.sqlite')
      const scenarioPath = join(iso.workspace, 'scenario.json')
      await writeFile(scenarioPath, JSON.stringify({
        version: '1.5.21',
        usage: true,
        steps: [
          {
            type: 'permission',
            toolCall: { toolCallId: 'tc-perm-clock', title: 'Write external record' },
            options: [
              { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
              { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
            ],
            expect: { outcome: 'selected', optionId: 'allow' },
          },
          {
            type: 'update',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done after approval.' } },
          },
        ],
      }))

      // Start virtual clock 2 hours behind wall clock so any wall-clock leak in permission creation
      // would set next_attempt_at_ms > virtualNow and fail immediate outbox.flush().
      let virtualNow = Date.now() - 2 * 3_600_000
      const sentNotifications: Array<{ token: string; notification: PushNotification }> = []
      const apns: ApnsClient = {
        async send(token, notification) {
          sentNotifications.push({ token, notification })
          return { status: 200, reason: '' }
        },
        close() {},
      }

      const opts = gatewayOptions({
        ...iso.environment,
        HACHIMI_DATABASE: dbPath,
        HACHIMI_DATA_DIR: iso.root,
        HACHIMI_WORKSPACE: iso.workspace,
        HACHIMI_AGY: iso.executable,
        HACHIMI_AUTH_TOKEN: 'test-owner-token',
        HACHIMI_APNS_URL: 'http://127.0.0.1:9',
        HACHIMI_REMINDERS_ENABLED: 'false',
        HACHIMI_HEARTBEAT_ENABLED: 'false',
        HACHIMI_ROUTER_MODEL_COORDINATION: 'false',
        FAKE_AGY_SCENARIO: scenarioPath,
        FAKE_AGY_DUMP: join(iso.workspace, 'dump'),
        FAKE_AGY_GATE_DIR: iso.gateDir,
      })

      const gateway = await createGateway({
        ...opts,
        launch: { ...opts.launch, environment: iso.environment, defaultModel: 'gemini-3.8-flash' },
        permissionLifetimeMs: 3_600_000,
        apns,
        outbox: { now: () => virtualNow },
      })

      const pendingPermissions: PermissionRequest[] = []
      const subscription = gateway.subscribe((frame) => {
        if (frame.type === 'permission.updated' && frame.permission.status === 'pending') {
          pendingPermissions.push(frame.permission)
        }
      }, 'background', () => true, 2, 6, null)

      try {
        {
          using db = openDatabase(dbPath)
          registerPushToken(db, 'device-perm-1', virtualNow, null, 'en')
        }
        const session = gateway.createSession('Permission Clock Test')

        // (a) Immediate delivery under a frozen clock (2h behind wall clock).
        await gateway.postMessage(session.id, randomUUID(), 'Trigger permission 1')
        await expect.poll(() => pendingPermissions.length, { timeout: 10_000 }).toBe(1)
        const perm1 = pendingPermissions[0]!
        expect(perm1.createdAtMs).toBe(virtualNow)
        expect(perm1.expiresAtMs).toBe(virtualNow + 3_600_000)

        await gateway.outbox.flush()
        expect(sentNotifications).toHaveLength(1)
        expect(sentNotifications[0]?.notification).toMatchObject({
          kind: 'permission',
          eventId: perm1.id,
          expiresAtMs: virtualNow + 3_600_000,
        })
        expect(readEvaluationPushDeliveries(dbPath, { kind: 'permission', dedupeKey: perm1.id })[0]).toMatchObject({
          status: 'delivered',
          deliveredAtMs: virtualNow,
          outcome: { result: 'sent', tokens: 1 },
        })

        const res1 = await gateway.resolvePermission(perm1.id, { outcome: 'selected', optionId: 'allow' })
        expect(res1.result).toBe('resolved')
        await expect.poll(() => gateway.snapshot(session.id)?.turn?.executionStatus, { timeout: 10_000 }).toBe('completed')

        // (b) Advance virtual clock by +4 hours (>1h lifetime and +2h ahead of wall clock):
        // newly created permission must use the same virtual clock so it neither misses flush nor expires early.
        virtualNow += 4 * 3_600_000
        await gateway.postMessage(session.id, randomUUID(), 'Trigger permission 2')
        await expect.poll(() => pendingPermissions.length, { timeout: 10_000 }).toBe(2)
        const perm2 = pendingPermissions[1]!
        expect(perm2.createdAtMs).toBe(virtualNow)
        expect(perm2.expiresAtMs).toBe(virtualNow + 3_600_000)

        await gateway.outbox.flush()
        const permissionPushesAfterAdvance = sentNotifications.filter((entry) => entry.notification.kind === 'permission')
        expect(permissionPushesAfterAdvance).toHaveLength(2)
        expect(permissionPushesAfterAdvance[1]?.notification).toMatchObject({
          kind: 'permission',
          eventId: perm2.id,
          expiresAtMs: virtualNow + 3_600_000,
        })
        expect(readEvaluationPushDeliveries(dbPath, { kind: 'permission', dedupeKey: perm2.id })[0]).toMatchObject({
          status: 'delivered',
          deliveredAtMs: virtualNow,
          suppressedReason: null,
          outcome: { result: 'sent', tokens: 1 },
        })

        const res2 = await gateway.resolvePermission(perm2.id, { outcome: 'selected', optionId: 'allow' })
        expect(res2.result).toBe('resolved')
        await expect.poll(() => gateway.snapshot(session.id)?.turn?.executionStatus, { timeout: 10_000 }).toBe('completed')
      } finally {
        subscription.close()
        await gateway.close()
      }
    } finally {
      await iso.cleanup()
    }
  }, 20_000)

  it('injects outbox now clock, drains due items with outbox.flush() without deadlocking on retry backoff, and reads push deliveries read-only', async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, 'outbox.sqlite')
      let virtualNow = Date.now() + 120_000
      let nextApnsResult: { status: number; reason: string } = { status: 200, reason: '' }
      const sentNotifications: Array<{ token: string; notification: PushNotification }> = []
      const apns: ApnsClient = {
        async send(token, notification) {
          sentNotifications.push({ token, notification })
          return nextApnsResult
        },
        close() {},
      }

      const gateway = await createGateway(baseGatewayOptions(dir, {
        path: dbPath,
        apns,
        outbox: { now: () => virtualNow },
      }))

      try {
        // Case 1: never enqueued
        expect(readEvaluationPushDeliveries(dbPath)).toEqual([])

        // Seed primary session & push token
        using db = openDatabase(dbPath)
        const sessionId = initializePrimary(db, virtualNow)
        registerPushToken(db, 'device-token-1', virtualNow, null, 'en')

        // Case 2: active UI client suppresses 'done' notification
        const activeSub = gateway.subscribe(() => {}, 'active', () => true, 2, 6, null)
        insertOutbox(db, {
          kind: 'done',
          sessionId,
          dedupeKey: 'turn-suppressed',
          payload: { messageId: 'msg-suppressed' },
          now: virtualNow,
        })
        await gateway.outbox.flush()
        activeSub.close()

        expect(sentNotifications).toHaveLength(0)
        const suppressed = readEvaluationPushDeliveries(dbPath, { dedupeKey: 'turn-suppressed' })
        expect(suppressed).toHaveLength(1)
        expect(suppressed[0]).toMatchObject({
          kind: 'done',
          dedupeKey: 'turn-suppressed',
          status: 'skipped',
          attempts: 1,
          deliveredAtMs: null,
          reason: 'active-ui-client',
          suppressedReason: 'active-ui-client',
          lastError: null,
          outcome: { result: 'suppressed', reason: 'active-ui-client' },
        })

        // Case 3: transient failure schedules retry backoff in the future; flush() returns immediately without deadlock
        nextApnsResult = { status: 503, reason: 'ServiceUnavailable' }
        insertOutbox(db, {
          kind: 'done',
          sessionId,
          dedupeKey: 'turn-retry',
          payload: { messageId: 'msg-retry' },
          now: virtualNow,
        })
        await gateway.outbox.flush()
        expect(sentNotifications).toHaveLength(1)

        const pendingRetry = readEvaluationPushDeliveries(dbPath, { dedupeKey: 'turn-retry' })
        expect(pendingRetry[0]).toMatchObject({
          status: 'pending',
          attempts: 1,
          nextAttemptAtMs: virtualNow + 1000,
          reason: 'ServiceUnavailable',
          suppressedReason: null,
          lastError: 'ServiceUnavailable',
          outcome: { result: 'failed', reason: 'ServiceUnavailable' },
        })

        // Advance virtual clock by 1000ms and recover APNs -> flush() delivers attempt 2
        virtualNow += 1000
        nextApnsResult = { status: 200, reason: '' }
        await gateway.outbox.flush()
        expect(sentNotifications).toHaveLength(2)

        const delivered = readEvaluationPushDeliveries(dbPath, { dedupeKey: 'turn-retry' })
        expect(delivered[0]).toMatchObject({
          status: 'delivered',
          attempts: 2,
          deliveredAtMs: virtualNow,
          reason: null,
          outcome: { result: 'sent', tokens: 1 },
        })

        // Case 4: ambient alert delivery carries variant & alertPreview in readback
        reconcileAmbientSources(db, [{
          connectorKind: 'composio',
          accountId: 'gmail',
          connectedAccountId: 'conn-1',
          label: 'Work Gmail',
          tools: { GMAIL_FETCH_EMAILS: '1' },
          scope: 'inbox',
          scopeHint: 'Inbox',
        }], virtualNow)
        const grantId = ambientGrants(db)[0]!.id
        changeAmbientGrant(db, grantId, { grantGeneration: 1, action: 'approve' }, virtualNow)
        const activeGrant = getAmbientGrant(db, grantId)!
        const savedAlert = transaction(db, () => recordAmbientAlertInTransaction(db, {
          grant: activeGrant,
          sessionId,
          sourceLabel: 'Work Gmail',
          now: virtualNow,
          text: 'Urgent alert',
          items: [{
            id: 'email-123',
            version: 'v1',
            urgency: 'high',
            title: 'Production incident',
            summary: 'DB failover triggered',
            sender: 'ops@example.test',
            subject: 'Alert: DB failover',
            receivedAtMs: virtualNow,
          }],
        }))
        expect(savedAlert).toBeDefined()
        const alertMsgId = savedAlert!.id

        const ambientRows: EvaluationPushDelivery[] = readEvaluationPushDeliveries(dbPath, { kind: 'ambient' })
        expect(ambientRows).toHaveLength(1)
        expect(ambientRows[0]).toMatchObject({
          kind: 'ambient',
          dedupeKey: alertMsgId,
          status: 'pending',
          variant: 'alert',
          sourceLabel: 'Work Gmail',
          alertPreview: {
            sourceLabel: 'Work Gmail',
            urgency: 'high',
            title: 'Production incident',
            summary: 'DB failover triggered',
            sender: 'ops@example.test',
            subject: 'Alert: DB failover',
            count: 1,
          },
        })
      } finally {
        await gateway.close()
      }
    })
  })

  it('injects ambient quota and exposes ambient.tick() through gateway', async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, 'ambient-quota.sqlite')
      let virtualNow = Date.UTC(2026, 11, 1, 12, 0, 0)
      const quotaCalls: number[] = []
      const stubOutbound: OutboundHttp = async () => ({
        status: 200,
        headers: { 'content-type': 'application/atom+xml' },
        body: Buffer.from('<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"></feed>'),
      })

      // Use fakeAgy so ambientIngest is enabled and scheduler has ingest + patrol.
      const iso = await createIsolation()
      try {
        await writeFile(join(iso.workspace, 'scenario.json'), JSON.stringify({ steps: [] }))
        const opts = gatewayOptions({
          ...iso.environment,
          HACHIMI_DATABASE: dbPath,
          HACHIMI_DATA_DIR: iso.root,
          HACHIMI_WORKSPACE: iso.workspace,
          HACHIMI_AGY: iso.executable,
          HACHIMI_AUTH_TOKEN: 'test-owner-token',
          HACHIMI_APNS_URL: 'http://127.0.0.1:9',
          HACHIMI_REMINDERS_ENABLED: 'false',
          HACHIMI_HEARTBEAT_ENABLED: 'false',
          FAKE_AGY_SCENARIO: join(iso.workspace, 'scenario.json'),
          FAKE_AGY_DUMP: join(iso.workspace, 'dump'),
          FAKE_AGY_GATE_DIR: iso.gateDir,
        })
        const gateway = await createGateway({
          ...opts,
          outbound: stubOutbound,
          ambient: {
            activeHours: { startMinute: 0, endMinute: 0, timeZone: 'UTC' },
            now: () => virtualNow,
            pollEveryMs: 2 ** 31 - 1,
            quota: async () => {
              quotaCalls.push(virtualNow)
              return {
                fetchedAtMs: virtualNow,
                groups: [{
                  name: 'Gemini',
                  buckets: [{ id: 'g-5h', name: '5h', window: '5h', remainingFraction: 0.1 }],
                }],
              }
            },
          },
        })

        try {
          using db = openDatabase(dbPath)
          reconcileAmbientSources(db, [{
            connectorKind: 'composio',
            accountId: 'gmail',
            connectedAccountId: 'conn-1',
            label: 'Mailbox',
            tools: { GMAIL_FETCH_EMAILS: '1' },
            scope: 'inbox',
            scopeHint: 'Inbox',
          }], virtualNow - watchInterval - 1000)
          const grant = ambientGrants(db)[0]!
          changeAmbientGrant(db, grant.id, { grantGeneration: grant.grantGeneration, action: 'approve' }, virtualNow - watchInterval - 1000)
          const query = resolvePublicQuery({ entityKind: 'arxiv_paper', entityId: '2511.04321', queryTemplate: 'arxiv_latest' })!
          commitAmbientPage(db, ambientGrants(db)[0]!, {
            cursor: '{}',
            objects: [{
              id: 'obj-1',
              version: 'v1',
              summary: 'Summary',
              question: {
                ...query,
                kind: 'unanswered_question',
                title: 'Watch item',
                approvalStatus: 'pending_approval',
                userContextAnchor: 'Calibration question',
              },
            }],
          }, virtualNow - watchInterval - 1000)
          const watchId = String(db.prepare('SELECT id FROM watch_items').get()?.id)
          changeWatch(db, watchId, virtualNow - watchInterval - 1000, query.resolvedPublicQuery)

          await gateway.ambient.tick()
          expect(quotaCalls).toEqual([virtualNow])

          // Within the 15-minute quota cache window, a subsequent tick reuses cached quota
          virtualNow += 30_000
          await gateway.ambient.tick()
          expect(quotaCalls).toEqual([virtualNow - 30_000])

          // Once 15 minutes pass on the virtual clock, tick() queries the injected quota provider again
          virtualNow += 15 * 60_000
          await gateway.ambient.tick()
          expect(quotaCalls).toEqual([virtualNow - 15 * 60_000 - 30_000, virtualNow])
        } finally {
          await gateway.close()
        }
      } finally {
        await iso.cleanup()
      }
    })
  })

  it('wires workerDiagnostics.observePrompt into AgyAcpExecutor constructed by createGateway', async () => {
    const iso = await createIsolation()
    try {
      const scenarioPath = join(iso.workspace, 'scenario.json')
      await writeFile(scenarioPath, JSON.stringify({
        version: '1.5.21',
        usage: true,
        steps: [{
          type: 'update',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Worker completed via fake-agy.' } },
        }],
      }))
      const observations: PromptObservation[] = []
      const opts = gatewayOptions({
        ...iso.environment,
        HACHIMI_DATABASE: join(iso.workspace, 'worker-obs.sqlite'),
        HACHIMI_DATA_DIR: iso.root,
        HACHIMI_WORKSPACE: iso.workspace,
        HACHIMI_AGY: iso.executable,
        HACHIMI_AUTH_TOKEN: 'test-owner-token',
        HACHIMI_APNS_URL: 'http://127.0.0.1:9',
        HACHIMI_REMINDERS_ENABLED: 'false',
        HACHIMI_HEARTBEAT_ENABLED: 'false',
        HACHIMI_ROUTER_MODEL_COORDINATION: 'false',
        FAKE_AGY_SCENARIO: scenarioPath,
        FAKE_AGY_DUMP: join(iso.workspace, 'dump'),
        FAKE_AGY_GATE_DIR: iso.gateDir,
      })
      const gateway = await createGateway({
        ...opts,
        launch: { ...opts.launch, environment: iso.environment, defaultModel: 'gemini-3.8-flash' },
        localAgyHome: iso.environment.HOME,
        agyAuth: { direct: true },
        workerDiagnostics: {
          observePrompt(obs) {
            observations.push(obs)
          },
        },
      })
      try {
        const posted = await gateway.postMessage(gateway.workbench.sessionId, randomUUID(), 'Run worker task')
        expect(posted).toBeDefined()
        await expect.poll(
          () => observations.some((obs) => obs.kind === 'end'),
          { timeout: 10_000 },
        ).toBe(true)

        expect(observations).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: 'start', mode: 'worker' }),
          expect.objectContaining({ kind: 'session', mode: 'worker', path: 'new' }),
          expect.objectContaining({ kind: 'negotiated', mode: 'worker' }),
          expect.objectContaining({ kind: 'prompt' }),
          expect.objectContaining({ kind: 'end', status: 'completed' }),
        ]))
      } finally {
        await gateway.close()
      }
    } finally {
      await iso.cleanup()
    }
  }, 20_000)

  it('preserves default serveGateway announce/stop compatibility and detaches signal handlers on stop()', async () => {
    await withTempDir(async (dir) => {
      const gateway = await createGateway(baseGatewayOptions(dir))
      const sigintBefore = process.listenerCount('SIGINT')
      const sigtermBefore = process.listenerCount('SIGTERM')
      const sigusr2Before = process.listenerCount('SIGUSR2')
      const stdoutWrites: string[] = []
      const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        stdoutWrites.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
        return true
      })
      const stopGateway = await serveGateway(gateway, 0)
      try {
        writeSpy.mockRestore()
        expect(stdoutWrites).toHaveLength(1)
        expect(JSON.parse(stdoutWrites[0] ?? '{}')).toEqual({ host: '127.0.0.1', port: stopGateway.port })
        expect(process.listenerCount('SIGINT')).toBe(sigintBefore + 1)
        expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore + 1)
        expect(process.listenerCount('SIGUSR2')).toBe(sigusr2Before + 1)
      } finally {
        writeSpy.mockRestore()
        stopGateway()
        await stopGateway.close()
        expect(stopGateway.server.listening).toBe(false)
        expect(process.listenerCount('SIGINT')).toBe(sigintBefore)
        expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore)
        expect(process.listenerCount('SIGUSR2')).toBe(sigusr2Before)
      }
    })
  })

  it('seeds memory items directly before createGateway preserving exact IDs and preference categories without legacy overwrite', async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, 'seeded-memory.sqlite')
      const now = Date.UTC(2026, 11, 2, 10, 0, 0)
      // Write workspace legacy markdown files that would overwrite/re-categorize if migration ran.
      await writeFile(join(dir, 'SOUL.md'), 'Legacy soul should be ignored\n')
      await writeFile(join(dir, 'USER.md'), 'Legacy user should be ignored\n')
      await mkdir(join(dir, 'memory'), { recursive: true })
      await writeFile(join(dir, 'memory', 'MEMORY.md'), 'Legacy memory should be ignored\n')

      const seedItems: EvaluationMemorySeedItem[] = [
        { id: 'mem-pref-1', category: 'preference', factKey: 'alert_focus', content: 'Always alert immediately on production database failovers.' },
        { id: 'mem-style-1', category: 'response_style', factKey: 'tone', content: 'Keep responses concise and structured.' },
        { id: 'mem-prof-1', category: 'user_profile', factKey: 'role', content: 'Staff infrastructure engineer.' },
        { id: 'mem-fact-1', category: 'ongoing_fact', factKey: 'cluster', content: 'Primary DB runs in us-west-2.' },
      ]

      const seeded = seedEvaluationMemoryItems(dbPath, seedItems, now)
      expect(seeded.map((item) => ({ id: item.id, category: item.category, factKey: item.factKey, content: item.content }))).toEqual([
        { id: 'mem-fact-1', category: 'ongoing_fact', factKey: 'cluster', content: 'Primary DB runs in us-west-2.' },
        { id: 'mem-pref-1', category: 'preference', factKey: 'alert_focus', content: 'Always alert immediately on production database failovers.' },
        { id: 'mem-style-1', category: 'response_style', factKey: 'tone', content: 'Keep responses concise and structured.' },
        { id: 'mem-prof-1', category: 'user_profile', factKey: 'role', content: 'Staff infrastructure engineer.' },
      ])

      const gateway = await createGateway(baseGatewayOptions(dir, { path: dbPath }))
      try {
        const memoryState = gateway.workbench.memory()
        expect(memoryState.items).toHaveLength(4)
        expect(memoryState.items.find((item) => item.id === 'mem-pref-1')).toMatchObject({
          id: 'mem-pref-1',
          category: 'preference',
          factKey: 'alert_focus',
          content: 'Always alert immediately on production database failovers.',
        })
        expect(memoryState.items.some((item) => item.content.includes('Legacy'))).toBe(false)
      } finally {
        await gateway.close()
      }
    })
  })

  it('reads watch-to-source and watch-to-notice associations read-only via readEvaluationWatchSources', async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, 'watch-sources.sqlite')
      const now = Date.UTC(2026, 11, 2, 10, 0, 0)
      let watchId = ''
      let grantId = ''
      let noticeMessageId = ''
      {
        using db = openDatabase(dbPath)
        const sessionId = initializePrimary(db, now)
        reconcileAmbientSources(db, [{
          connectorKind: 'composio',
          accountId: 'gmail',
          connectedAccountId: 'conn-1',
          label: 'Work Gmail',
          tools: { GMAIL_FETCH_EMAILS: '1' },
          scope: 'inbox',
          scopeHint: 'Inbox',
        }], now)
        grantId = ambientGrants(db)[0]!.id
        changeAmbientGrant(db, grantId, { grantGeneration: 1, action: 'approve' }, now)
        const grant = getAmbientGrant(db, grantId)!
        const query = resolvePublicQuery({ entityKind: 'arxiv_paper', entityId: '2511.04321', queryTemplate: 'arxiv_latest' })!

        commitAmbientPage(db, grant, {
          cursor: 'c1',
          objects: [{
            id: 'obj-1',
            version: 'v1',
            summary: 'First clustered email',
            question: {
              ...query,
              kind: 'unanswered_question',
              title: 'Sensor drift',
              approvalStatus: 'approved',
              userContextAnchor: 'Initial question',
            },
          }],
        }, now + 1)

        watchId = String(db.prepare('SELECT id FROM watch_items').get()?.id)
        commitAmbientPage(db, getAmbientGrant(db, grantId)!, {
          cursor: 'c2',
          objects: [{
            id: 'obj-2',
            version: 'v1',
            summary: 'Second clustered email',
            mergeIntoWatchId: watchId,
            question: {
              ...query,
              kind: 'unanswered_question',
              title: 'Sensor drift',
              approvalStatus: 'approved',
              userContextAnchor: 'Follow-up question',
            },
          }],
        }, now + 2)

        changeWatch(db, watchId, now + 3, query.resolvedPublicQuery)
        const claim1 = claimAmbientWatch(db, now + 3, 1)!
        expect(claim1).toBeDefined()
        expect(commitAmbientCheck(db, claim1, now + 3, sessionId, { snapshot: { version: '1', text: 'Baseline' }, fingerprint: 'fp-1' })).toEqual({})
        const afterClaim1 = db.prepare('SELECT id, last_fingerprint, public_snapshot_json, next_check_at_ms FROM watch_items').all()
        expect(afterClaim1).toHaveLength(1)
        expect(afterClaim1[0]?.last_fingerprint).toBe('fp-1')

        const claim2 = claimAmbientWatch(db, now + 3 + watchInterval + 1, 1)!
        expect(claim2).toBeDefined()
        expect(claim2.priorSnapshot).toEqual({ version: '1', text: 'Baseline' })
        const noticed = commitAmbientCheck(db, claim2, now + 3 + watchInterval + 1, sessionId, {
          snapshot: { version: '2', text: 'New calibration result' },
          fingerprint: 'fp-2',
          text: 'Calibration improved by 30%',
        })
        expect(noticed?.message).toBeDefined()
        noticeMessageId = noticed!.message!.id
      }

      const links: Record<string, EvaluationWatchSourceLink> = readEvaluationWatchSources(dbPath)
      expect(links[watchId]).toEqual({
        sourceGrantId: grantId,
        sourceObjectIds: ['obj-1', 'obj-2'],
        noticeMessageIds: [noticeMessageId],
      })
    })
  })

  it('reads router decisions, supervisor auto-replies, checkins, and handbacks read-only via readEvaluationAutonomyTrace', async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, 'autonomy-trace.sqlite')
      const now = Date.UTC(2026, 11, 2, 10, 0, 0)
      const epoch = randomUUID()
      let routerTurnId = ''
      let threadSessionId = ''
      let autoReplyMsgId = ''
      let workerTurnId = ''

      {
        using db = openDatabase(dbPath)
        const primarySessionId = initializePrimary(db, now)

        // 1. Committed router decision with negotiated model in usage_attempts
        const admitted = admitPrimaryMessage(db, primarySessionId, { localId: 'msg-r1', text: 'Run task' }, {
          now, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
        })
        if (admitted.result !== 'created') throw new Error('expected created')
        const routerTask = claimTask(db, primarySessionId, 'router', epoch, now + 1)!
        routerTurnId = routerTask.id
        insertRouterDecision(db, routerTask, true, now + 1)
        const attemptId = randomUUID()
        beginModelUsage(db, {
          id: attemptId,
          context: { role: 'router', origin: 'router_coord', turnId: routerTurnId, productSessionId: primarySessionId },
          processId: 'proc-r', processGeneration: 1,
          acpSessionId: 'acp-r1', providerVersion: null, negotiatedModel: 'gemini-3.8-pro', startedAtMs: now + 1,
        })
        const committed = commitRouterMutation(db, routerTask, {
          action: 'dispatch_worker',
          callId: 'call-1',
          opening: 'Starting worker',
          input: { dispatchKey: 'k1', title: 'Worker Task', instruction: 'Do work', attachmentIds: [] },
        }, now + 2)
        workerTurnId = committed!.worker!.id

        // 2. Handback on worker turn
        db.prepare("UPDATE turns SET execution_status = 'running' WHERE id = ?").run(workerTurnId)
        const workerTask = db.prepare('SELECT * FROM turns WHERE id = ?').get(workerTurnId)
        expect(workerTask).toBeDefined()
        const handback = commitWorkerHandback(db, committed!.worker!, {
          reason: 'wrong_scope',
          summary: 'Needs direct reply instead',
          suggestedAction: 'direct_reply',
        }, now + 3, epoch)
        expect(handback).toBeDefined()

        // 3. Task thread + supervisor auto-reply + checkin
        const threadCreated = transaction(db, () => createTaskThreadInTransaction(db, primarySessionId, {
          localId: 'tt-1', title: 'Subsession work', text: 'Investigate logs',
        }, { now: now + 10, runEpoch: epoch, maxPromptBytes }, { key: 'client:tt-1', brief: 'Investigate production log spikes' }))
        if (threadCreated.result !== 'created') throw new Error('expected thread created')
        threadSessionId = threadCreated.taskThread.sessionId
        const sourceTurn = threadCreated.turn!
        db.prepare("UPDATE turns SET execution_status = 'completed', ended_at_ms = ? WHERE id = ?").run(now + 11, sourceTurn.id)
        transaction(db, () => {
          enqueueSupervisorJobInTransaction(db, {
            sourceTurnId: sourceTurn.id,
            threadSessionId,
            sourceStatus: 'completed',
            sourceReason: null,
            now: now + 11,
          })
        })
        db.prepare("UPDATE task_thread_supervisor_jobs SET status = 'running' WHERE source_turn_id = ?").run(sourceTurn.id)
        const autoReply = commitSupervisorAutoReply(db, {
          sourceTurnId: sourceTurn.id,
          primarySessionId,
          threadSessionId,
          replyText: 'Continue with step 2',
          reason: 'next_step',
          expectedPrivacyRevision: workerMemoryPrivacyRevision(db),
          now: now + 12,
        })
        if (!autoReply || autoReply.declined) throw new Error('unexpected declined autoReply')
        autoReplyMsgId = autoReply.message.id

        // Add a second job + checkin on the same thread
        const threadCreated2 = transaction(db, () => createTaskThreadInTransaction(db, primarySessionId, {
          localId: 'tt-2', title: 'Second check', text: 'Ask user',
        }, { now: now + 20, runEpoch: epoch, maxPromptBytes }, { key: 'client:tt-2' }))
        if (threadCreated2.result !== 'created') throw new Error('expected thread 2 created')
        const thread2Id = threadCreated2.taskThread.sessionId
        const sourceTurn2 = threadCreated2.turn!
        db.prepare("UPDATE turns SET execution_status = 'completed', ended_at_ms = ? WHERE id = ?").run(now + 21, sourceTurn2.id)
        transaction(db, () => {
          enqueueSupervisorJobInTransaction(db, {
            sourceTurnId: sourceTurn2.id,
            threadSessionId: thread2Id,
            sourceStatus: 'completed',
            sourceReason: null,
            now: now + 21,
          })
        })
        db.prepare("UPDATE task_thread_supervisor_jobs SET status = 'running' WHERE source_turn_id = ?").run(sourceTurn2.id)
        const checkin = commitSupervisorCheckin(db, {
          sourceTurnId: sourceTurn2.id,
          primarySessionId,
          threadSessionId: thread2Id,
          category: 'question',
          summary: 'Which target env?',
          plainText: 'Which target env?',
          now: now + 22,
        })
        expect(checkin?.suppressed).toBe(false)
      }

      const trace: EvaluationAutonomyTrace = readEvaluationAutonomyTrace(dbPath)
      expect(trace.routerDecisions).toEqual(expect.arrayContaining([
        expect.objectContaining({
          turnId: routerTurnId,
          action: 'dispatch_worker',
          model: 'gemini-3.8-pro',
        }),
      ]))
      expect(trace.supervisorAutoReplies).toEqual([
        { taskSessionId: threadSessionId, count: 1, messageIds: [autoReplyMsgId] },
      ])
      expect(trace.checkins).toHaveLength(1)
      expect(trace.checkins[0]?.count).toBe(1)
      expect(trace.handbacks).toEqual([
        { turnId: workerTurnId, reason: 'wrong_scope' },
      ])
      expect(trace.threadInitialBriefs).toEqual({
        [threadSessionId]: 'Investigate production log spikes',
      })
      expect(trace.supervisorJobs).toEqual(expect.arrayContaining([
        expect.objectContaining({
          threadSessionId,
          sourceStatus: 'completed',
          status: 'auto_replied',
          consecutiveAutoReplies: 1,
        }),
        expect.objectContaining({
          sourceStatus: 'completed',
          status: 'notified_user',
          consecutiveAutoReplies: 0,
        }),
      ]))
    })
  })

  it('exposes hasDangerousAlertMarkup for alert link validation', () => {
    expect(hasDangerousAlertMarkup('Click [here](https://evil.example/phish)')).toBe(true)
    expect(hasDangerousAlertMarkup('Server CPU exceeded 90% on primary-db.')).toBe(false)
  })

  it('passes brokerPort into scopedWorkerWire for non-socket fakeAgy without scopedLaunch while rejecting invalid ports', async () => {
    const iso = await createIsolation()
    try {
      const workspace = await realpath(iso.workspace)
      const chainId = randomUUID()
      const stableDir = join(workspace, '.hachimi-worker', chainId)
      await mkdir(stableDir, { recursive: true, mode: 0o700 })
      await mkdir(join(workspace, 'reports'), { recursive: true, mode: 0o750 })
      const scenarioPath = join(iso.root, 'scenario.json')
      await writeFile(scenarioPath, JSON.stringify({
        version: '1.5.21',
        steps: [{
          type: 'update',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Linux fakeAgy scoped path OK' } },
        }],
      }))
      const sessionCache = createSessionCache(await prepareSessionCacheRoot(iso.root, 'worker'))
      const identity = await sessionCache.credential(iso.environment.HOME, true)
      const bearer = 'Bearer ' + randomBytes(32).toString('base64url')
      const brokerHits: string[] = []
      const mcpStub = createHttpServer((req, res) => {
        if (req.url !== '/mcp' || req.headers.authorization !== bearer) {
          res.writeHead(401)
          res.end()
          return
        }
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
          const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: unknown; method?: string }
          if (msg.method) brokerHits.push(msg.method)
          if (msg.method === 'notifications/initialized') {
            res.writeHead(202)
            res.end()
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          if (msg.method === 'initialize') {
            res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }))
            return
          }
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }))
        })
      })
      mcpStub.listen(0, '127.0.0.1')
      await once(mcpStub, 'listening')
      const brokerPort = (mcpStub.address() as { port: number }).port
      const mcpServers = [{
        type: 'http' as const,
        name: 'hachimi_workbench',
        url: `http://127.0.0.1:${brokerPort}/mcp`,
        headers: [{ name: 'Authorization' as const, value: bearer }],
      }]

      try {
        const runWithPort = async (
          configuredPort: number | undefined,
          suffix: string,
          overrides: {
            servers?: typeof mcpServers
            args?: readonly string[]
            requireProfile?: boolean
          } = {},
        ) => {
          const servers = overrides.servers ?? mcpServers
          const wireLog = join(iso.root, `wire-${suffix}.jsonl`)
          const reportScope = randomUUID()
          const activation = workerActivationSchema.parse({
            format: 1,
            role: 'worker',
            mode: 'scoped',
            homeScope: randomUUID(),
            chainId,
            fence: 1,
            epoch: randomUUID(),
            account: identity.account,
            credential: identity.credential,
            cwd: stableDir,
            reportScope,
            mcpServers: servers,
          })
          const executor = new AgyAcpExecutor({
            executable: iso.executable,
            args: overrides.args ?? ['acp', '--sandbox'],
            cwd: workspace,
            environment: {
              ...iso.environment,
              ...(overrides.requireProfile ? { FAKE_AGY_REQUIRE_PROFILE: '1' } : {}),
            },
            fakeAgy: { scenarioPath, dumpPath: join(iso.root, `dump-${suffix}`), gateDir: iso.gateDir, wireLog },
            scopedLaunch: undefined,
            sessionCache,
            brokerPort: configuredPort,
          }, () => {}, () => {})
          try {
            const status = await executor.execute({
              usage: { role: 'worker', origin: 'primary_worker' },
              sessionId: randomUUID(),
              text: 'Run Linux fakeAgy continuation',
              cwd: stableDir,
              mcpServers: servers,
              signal: new AbortController().signal,
              continuation: {
                activation,
                blocks: async () => [{ type: 'text', text: 'Run Linux fakeAgy continuation' }],
                onPrepared() {},
                beforePrompt() {},
                onQuiescent() {},
              },
              onUpdate() {},
              async onPermission() { return { outcome: 'cancelled' } },
            })
            const rawWire = await readFile(wireLog, 'utf8').catch(() => '')
            const methods = rawWire.trim().split('\n').filter(Boolean)
              .map((line) => JSON.parse(line) as { direction: string; line: string })
              .filter(({ direction }) => direction === 'in')
              .map(({ line }) => JSON.parse(line) as { method?: string; params?: { mcpServers?: { name: string }[] } })
            return { status, methods, reportScope }
          } finally {
            await executor.close()
          }
        }

        const ok = await runWithPort(brokerPort, 'valid')
        expect(ok.status).toBe('completed')
        expect(ok.methods.find((m) => m.method === 'session/new')?.params?.mcpServers?.map((s) => s.name)).toEqual(['hachimi_workbench'])
        expect(brokerHits).toEqual(['initialize', 'notifications/initialized', 'tools/list'])
        expect((await stat(join(workspace, 'reports', ok.reportScope))).isDirectory()).toBe(true)

        const noBrokerReport = await runWithPort(undefined, 'no-broker-empty-mcp', { servers: [] })
        expect(noBrokerReport.status).toBe('completed')
        expect((await stat(join(workspace, 'reports', noBrokerReport.reportScope))).isDirectory()).toBe(true)

        const scopedProfile = await runWithPort(brokerPort, 'scoped-profile', {
          args: ['acp', '--sandbox', '--include-default-customizations=false'],
          requireProfile: true,
        })
        expect(scopedProfile.status).toBe('completed')
        expect((await stat(join(workspace, 'reports', scopedProfile.reportScope))).isDirectory()).toBe(true)

        const wrongPort = await runWithPort(brokerPort + 1, 'wrong-port')
        expect(wrongPort.status).toBe('failed')
        expect(wrongPort.methods.some((m) => m.method === 'initialize')).toBe(true)
        expect(wrongPort.methods.some((m) => m.method === 'session/new')).toBe(false)

        const missingPort = await runWithPort(undefined, 'missing-port')
        expect(missingPort.status).toBe('failed')
        expect(missingPort.methods.some((m) => m.method === 'initialize')).toBe(true)
        expect(missingPort.methods.some((m) => m.method === 'session/new')).toBe(false)
      } finally {
        await new Promise<void>((resolveClose) => mcpStub.close(() => resolveClose()))
      }
    } finally {
      await iso.cleanup()
    }
  }, 25_000)
})
