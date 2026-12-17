import { randomBytes, randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  composioAppsSchema,
  composioCatalogSchema,
  decodePairingBundle,
  primaryBootstrapSchema,
} from '@hachimi/protocol'
import {
  completePendingComposioOAuth,
  connectComposioAccount,
  disconnectComposioAccount,
  emitComposioEvent,
  provisionTempVaultKeys,
  startComposioFuzzMock,
  withAmbientActiveHours,
} from '../src/composio-fuzz-mock.ts'
import { createIsolation, startIsolatedServer } from '../src/isolated-process.ts'
import {
  allocateFreePort,
  buildFuzzScenario,
  collectXray,
  issueOpsPairing,
  writeScenarioAtomically,
} from '../src/ui-fuzz-sandbox.ts'
import type { SandboxState } from '../src/ui-fuzz-sandbox.ts'

async function readEffects(dumpPath: string): Promise<string[]> {
  try {
    const raw = await readFile(dumpPath + '.effects', 'utf8')
    return raw.trim().split('\n').filter(Boolean)
  } catch {
    return []
  }
}

describe('ui-fuzz-sandbox and fake-agy optional permission semantics', () => {
  it('supports reject without side-effects and allow with side-effects, ops pairing bound to proxyOrigin, and xray collection', async () => {
    const isolation = await createIsolation()
    const scenarioPath = join(isolation.root, 'scenario.json')
    const dumpPath = join(isolation.root, 'dump.json')
    const gatewayLogPath = join(isolation.root, 'gateway.log')
    const wireLogPath = join(isolation.root, 'wire.log')

    const proxyPort = await allocateFreePort()
    const opsPort = await allocateFreePort()
    const proxyOrigin = `http://127.0.0.1:${proxyPort}`
    const opsToken = randomBytes(16).toString('base64url')

    const approval = buildFuzzScenario('approval')
    await writeScenarioAtomically(scenarioPath, approval.scenario)
    await writeFile(gatewayLogPath, 'boot-line\n')

    const server = await startIsolatedServer(isolation, 'http://127.0.0.1:9000', {
      routerEnabled: true,
      workerSlots: 2,
      ops: { port: opsPort, token: opsToken, publicOrigin: proxyOrigin },
      fakeAgy: { scenarioPath, dumpPath, gateDir: isolation.gateDir },
      fakeWireLog: wireLogPath,
    })

    const authHeaders = {
      Authorization: 'Bearer ' + server.authToken,
      'Content-Type': 'application/json',
    }

    try {
      // 1. Ops pairing code embeds proxyOrigin rather than raw gateway URL.
      const pairing = await issueOpsPairing(opsPort, opsToken, proxyOrigin, 'Fuzz Owner', 'owner')
      const bundle = decodePairingBundle(pairing.pairing)
      expect(bundle?.url).toBe(proxyOrigin)

      // 2. Reject decision skips downstream effect and delivers rejectedText cleanly.
      const sendReject = await fetch(`${server.url}/api/primary/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ localId: randomUUID(), text: '测试拒绝审批分支' }),
      })
      expect(sendReject.status).toBe(200)

      const pendingReject = await vi.waitFor(async () => {
        const res = await fetch(`${server.url}/api/primary/bootstrap?limit=50&taskLimit=20`, { headers: authHeaders })
        const boot = primaryBootstrapSchema.parse(await res.json())
        const perm = boot.pendingPermissions.find((p) => p.status === 'pending')
        expect(perm).toBeDefined()
        return perm!
      }, { timeout: 8000 })

      const resolveReject = await fetch(`${server.url}/api/permissions/${pendingReject.id}/resolve`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ outcome: 'selected', optionId: 'fuzz-reject-once' }),
      })
      expect(resolveReject.status).toBe(200)

      await vi.waitFor(async () => {
        const res = await fetch(`${server.url}/api/primary/bootstrap?limit=50&taskLimit=20`, { headers: authHeaders })
        const boot = primaryBootstrapSchema.parse(await res.json())
        expect(boot.tailMessages.some((m) => m.role === 'assistant' && m.text.includes('已按你的决定取消该外部操作'))).toBe(true)
      }, { timeout: 8000 })
      expect(await readEffects(dumpPath)).not.toContain('fuzz-approved-write')

      // 3. Allow decision executes effect and finishes normally.
      const sendAllow = await fetch(`${server.url}/api/primary/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ localId: randomUUID(), text: '测试允许审批分支' }),
      })
      expect(sendAllow.status).toBe(200)

      const pendingAllow = await vi.waitFor(async () => {
        const res = await fetch(`${server.url}/api/primary/bootstrap?limit=50&taskLimit=20`, { headers: authHeaders })
        const boot = primaryBootstrapSchema.parse(await res.json())
        const perm = boot.pendingPermissions.find((p) => p.status === 'pending')
        expect(perm).toBeDefined()
        return perm!
      }, { timeout: 8000 })

      const resolveAllow = await fetch(`${server.url}/api/permissions/${pendingAllow.id}/resolve`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ outcome: 'selected', optionId: 'fuzz-allow-once' }),
      })
      expect(resolveAllow.status).toBe(200)

      await vi.waitFor(async () => {
        const res = await fetch(`${server.url}/api/primary/bootstrap?limit=50&taskLimit=20`, { headers: authHeaders })
        const boot = primaryBootstrapSchema.parse(await res.json())
        expect(boot.tailMessages.some((m) => m.role === 'assistant' && m.text.includes('模拟外部写入已完成'))).toBe(true)
      }, { timeout: 8000 })
      expect(await readEffects(dumpPath)).toContain('fuzz-approved-write')

      // 4. collectXray gathers REST state, gateway log delta, and wire log tail cleanly.
      const xray = await collectXray({
        runId: 'test-run',
        mode: 'fake-agy',
        pid: process.pid,
        startedAtMs: Date.now(),
        gatewayUrl: server.url,
        authToken: server.authToken,
        opsPort,
        opsToken,
        proxyPort,
        proxyOrigin,
        distDir: join(isolation.root, 'dist'),
        scenarioPath,
        gateDir: isolation.gateDir,
        gatewayLogPath,
        wireLogPath,
        lastGateName: null,
        lastLogOffset: 0,
      })
      expect(xray.lastSeq).toBeGreaterThan(0)
      expect(xray.gatewayLogDelta).toContain('boot-line')
      expect(xray.recentWireEvents.length).toBeGreaterThan(0)
    } finally {
      await server.stop('SIGTERM', 3000)
      await isolation.cleanup()
    }
  }, 15_000)

  it('generates distinct random gate names for slow-gate profile', () => {
    const a = buildFuzzScenario('slow-gate')
    const b = buildFuzzScenario('slow-gate')
    expect(a.gateName).toMatch(/^fuzz-gate-[a-f0-9]{8}$/u)
    expect(b.gateName).toMatch(/^fuzz-gate-[a-f0-9]{8}$/u)
    expect(a.gateName).not.toBe(b.gateName)
  })

  it('supports Composio mock catalog, composio-connect Gmail + Ambient Invite, composio-emit-event Ambient Alert, complete-oauth, and disconnect', async () => {
    const isolation = await createIsolation()
    const scenarioPath = join(isolation.root, 'scenario.json')
    const dumpPath = join(isolation.root, 'dump.json')
    const gatewayLogPath = join(isolation.root, 'gateway.log')
    const wireLogPath = join(isolation.root, 'wire.log')

    const vaultKeysPath = await provisionTempVaultKeys(isolation.root)
    const composioMock = await startComposioFuzzMock()
    const proxyPort = await allocateFreePort()
    const opsPort = await allocateFreePort()
    const proxyOrigin = `http://127.0.0.1:${proxyPort}`
    const opsToken = randomBytes(16).toString('base64url')

    await writeScenarioAtomically(scenarioPath, buildFuzzScenario('normal').scenario)
    await writeFile(gatewayLogPath, 'composio-boot\n')

    const server = await startIsolatedServer(
      withAmbientActiveHours(isolation),
      'http://127.0.0.1:9000',
      {
        routerEnabled: true,
        workerSlots: 2,
        localMode: true,
        composioBrokerUrl: composioMock.brokerUrl,
        vaultKeysPath,
        ops: { port: opsPort, token: opsToken, publicOrigin: proxyOrigin },
        fakeAgy: { scenarioPath, dumpPath, gateDir: isolation.gateDir },
        fakeWireLog: wireLogPath,
      },
    )

    const authHeaders = {
      Authorization: 'Bearer ' + server.authToken,
      'Content-Type': 'application/json',
    }
    const state: SandboxState = {
      runId: 'composio-test-run',
      mode: 'fake-agy',
      pid: process.pid,
      startedAtMs: Date.now(),
      gatewayUrl: server.url,
      authToken: server.authToken,
      opsPort,
      opsToken,
      proxyPort,
      proxyOrigin,
      distDir: join(isolation.root, 'dist'),
      scenarioPath,
      gateDir: isolation.gateDir,
      gatewayLogPath,
      wireLogPath,
      lastGateName: null,
      lastLogOffset: 0,
      composioBrokerUrl: composioMock.brokerUrl,
      composioControlUrl: composioMock.controlUrl,
      composioControlToken: composioMock.controlToken,
    }

    try {
      // 1. Control server enforces bearer auth.
      const unauth = await fetch(`${composioMock.controlUrl}/health`)
      expect(unauth.status).toBe(401)

      // 2. Gateway exposes managed Composio broker & toolkit catalog.
      const appsInit = composioAppsSchema.parse(
        await (await fetch(`${server.url}/api/apps/composio`, { headers: authHeaders })).json(),
      )
      expect(appsInit.managedBroker).toBe(true)
      const catalogRes = await fetch(`${server.url}/api/apps/composio/toolkits?q=gmail`, { headers: authHeaders })
      expect(catalogRes.status).toBe(200)
      const catalog = composioCatalogSchema.parse(await catalogRes.json())
      expect(catalog.toolkits.some((t) => t.slug === 'gmail')).toBe(true)

      // 3. composio-connect completes mock OAuth and surfaces connected Gmail + Ambient Invite.
      const connected = await connectComposioAccount(state, { toolkit: 'gmail', alias: 'Fuzz Mail' })
      expect(connected.status).toBe('ready')
      expect(connected.toolkit).toBe('gmail')
      expect(connected.ambientGrant?.lastStatus).toBe('invited')
      expect(connected.ambientGrant?.enabled).toBe(false)

      const xrayAfterConnect = await collectXray(state)
      const xrayComposio = xrayAfterConnect.composio as {
        managedBroker: boolean
        accounts: Array<{ toolkit: string; status: string; label: string }>
      }
      const xrayAmbient = xrayAfterConnect.ambient as {
        grants: Array<{ id: string; lastStatus: string; grantGeneration: number }>
        systemNotices: Array<{ text: string }>
      }
      expect(xrayComposio.managedBroker).toBe(true)
      expect(xrayComposio.accounts).toContainEqual(expect.objectContaining({
        toolkit: 'gmail',
        status: 'ready',
        label: 'Fuzz Mail',
      }))
      expect(xrayAmbient.grants[0]).toMatchObject({ lastStatus: 'invited' })
      expect(xrayAmbient.systemNotices.some((n) => n.text.includes('Gmail'))).toBe(true)

      // 4. Approve Gmail ambient grant, then emit synthetic external email -> real Ambient Alert card in primary chat.
      const grant = connected.ambientGrant!
      const approveRes = await fetch(`${server.url}/api/ambient/sources/${grant.id}`, {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({ action: 'approve', grantGeneration: grant.grantGeneration }),
      })
      expect(approveRes.status).toBe(204)

      const emitted = await emitComposioEvent(state, {
        toolkit: 'gmail',
        subject: 'P0 线上告警：支付通道超时',
        from: 'oncall@prod.example',
        snippet: '欧洲节点 P99 延迟突破 8s，请立即确认切流方案。',
      })
      expect(emitted.ok).toBe(true)
      expect(emitted.triggeredGrants.length).toBe(1)
      expect(composioMock.mock.world.emails[0]?.subject).toBe('P0 线上告警：支付通道超时')

      await vi.waitFor(async () => {
        const bootRes = await fetch(`${server.url}/api/primary/bootstrap?limit=50&taskLimit=20&taskThreadsV7=1`, { headers: authHeaders })
        const boot = primaryBootstrapSchema.parse(await bootRes.json())
        const alertMsg = boot.tailMessages.find((m) => m.ambientAlert !== undefined)
        expect(alertMsg).toBeDefined()
        expect(alertMsg!.ambientAlert!.items[0]).toMatchObject({
          sender: 'oncall@prod.example',
          subject: 'P0 线上告警：支付通道超时',
        })
      }, { timeout: 15_000 })
      expect(composioMock.mock.executions.some((e) => e.toolSlug === 'GMAIL_FETCH_EMAILS')).toBe(true)

      const xrayAfterAlert = await collectXray(state)
      const xrayAmbientAlert = xrayAfterAlert.ambient as {
        ambientAlerts: Array<{ sourceLabel: string; items: Array<{ sender?: string; subject?: string }> }>
      }
      expect(xrayAmbientAlert.ambientAlerts.length).toBeGreaterThanOrEqual(1)
      expect(xrayAmbientAlert.ambientAlerts[0]?.items[0]).toMatchObject({
        sender: 'oncall@prod.example',
        subject: 'P0 线上告警：支付通道超时',
      })

      // 4b. R4-B1 regression: wait until Gmail grant settles to steady-state lastStatus: 'synced',
      // verify --no-sync performs 0 grant mutations, then verify emitComposioEvent triggers pause_enable_resync (G -> G+2) and ingests the 2nd alert.
      let syncedGrant!: { id: string; accountId: string; lastStatus: string; grantGeneration: number; lastSyncAtMs: number | null; enabled: boolean }
      await vi.waitFor(async () => {
        const ambRes = await fetch(`${server.url}/api/ambient?v=2`, { headers: authHeaders })
        const amb = (await ambRes.json()) as { grants: Array<typeof syncedGrant> }
        const found = amb.grants.find((g) => g.id === grant.id)
        expect(found).toBeDefined()
        expect(found!.lastStatus).toBe('synced')
        expect(found!.lastSyncAtMs).not.toBeNull()
        syncedGrant = found!
      }, { timeout: 15_000 })
      const genBefore = syncedGrant.grantGeneration

      const noSyncEmitted = await emitComposioEvent(state, {
        toolkit: 'gmail',
        subject: 'R4 NoSync Check',
        from: 'nosync@prod.example',
        snippet: 'Should not mutate grant generation when triggerSync=false.',
        triggerSync: false,
      })
      expect(noSyncEmitted.ok).toBe(true)
      expect(noSyncEmitted.triggeredGrants).toEqual([])
      expect(noSyncEmitted.skippedGrants).toEqual([])
      const ambAfterNoSync = (await (await fetch(`${server.url}/api/ambient?v=2`, { headers: authHeaders })).json()) as {
        grants: Array<typeof syncedGrant>
      }
      expect(ambAfterNoSync.grants.find((g) => g.id === grant.id)?.grantGeneration).toBe(genBefore)

      const secondSubject = `R4 Synced Resync ${Date.now()}`
      const resyncEmitted = await emitComposioEvent(state, {
        toolkit: 'gmail',
        subject: secondSubject,
        from: 'resync@prod.example',
        snippet: 'Critical payment gateway failover detected after initial sync.',
      })
      expect(resyncEmitted.ok).toBe(true)
      expect(resyncEmitted.triggeredGrants).toContainEqual({
        grantId: grant.id,
        accountId: syncedGrant.accountId,
        mode: 'pause_enable_resync',
      })
      const ambAfterResync = (await (await fetch(`${server.url}/api/ambient?v=2`, { headers: authHeaders })).json()) as {
        grants: Array<typeof syncedGrant>
      }
      expect(ambAfterResync.grants.find((g) => g.id === grant.id)?.grantGeneration).toBe(genBefore + 2)

      await vi.waitFor(async () => {
        const bootRes = await fetch(`${server.url}/api/primary/bootstrap?limit=50&taskLimit=20&taskThreadsV7=1`, { headers: authHeaders })
        const boot = primaryBootstrapSchema.parse(await bootRes.json())
        const secondAlert = boot.tailMessages.find((m) => m.ambientAlert?.items.some((item) => item.subject === secondSubject))
        expect(secondAlert).toBeDefined()
      }, { timeout: 15_000 })

      // 4c. Paused/disabled grant is skipped cleanly without mutating generation.
      const ambBeforePause = (await (await fetch(`${server.url}/api/ambient?v=2`, { headers: authHeaders })).json()) as {
        grants: Array<typeof syncedGrant>
      }
      const activeGrant = ambBeforePause.grants.find((g) => g.id === grant.id)!
      const pauseRes = await fetch(`${server.url}/api/ambient/sources/${grant.id}`, {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({ action: 'pause', grantGeneration: activeGrant.grantGeneration }),
      })
      expect(pauseRes.status).toBe(204)
      const pausedGen = activeGrant.grantGeneration + 1
      const skippedEmit = await emitComposioEvent(state, {
        toolkit: 'gmail',
        subject: 'Skipped While Paused',
        from: 'paused@prod.example',
        snippet: 'Must skip paused grant.',
      })
      expect(skippedEmit.triggeredGrants).toEqual([])
      expect(skippedEmit.skippedGrants).toContainEqual(expect.objectContaining({
        grantId: grant.id,
        enabled: false,
      }))
      const ambAfterSkipped = (await (await fetch(`${server.url}/api/ambient?v=2`, { headers: authHeaders })).json()) as {
        grants: Array<typeof syncedGrant>
      }
      expect(ambAfterSkipped.grants.find((g) => g.id === grant.id)?.grantGeneration).toBe(pausedGen)

      // 5. UI-initiated OAuth link completed via composio-complete-oauth, then disconnected via composio-disconnect.
      const draftRes = await fetch(`${server.url}/api/apps/composio/accounts`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ toolkit: 'googlecalendar', label: 'UI Calendar' }),
      })
      expect(draftRes.status).toBe(201)
      const draft = (await draftRes.json()) as { id: string }
      const startRes = await fetch(`${server.url}/api/apps/composio/accounts/${draft.id}/connect`, {
        method: 'POST',
        headers: authHeaders,
      })
      expect(startRes.status).toBe(200)

      const oauthDone = await completePendingComposioOAuth(state)
      expect(oauthDone.ok).toBe(true)
      expect(oauthDone.completedCount).toBe(1)

      const appsAfter = composioAppsSchema.parse(
        await (await fetch(`${server.url}/api/apps/composio`, { headers: authHeaders })).json(),
      )
      expect(appsAfter.accounts.find((a) => a.id === draft.id)?.status).toBe('ready')

      const disconnected = await disconnectComposioAccount(state, { toolkit: 'googlecalendar' })
      expect(disconnected.disconnectedCount).toBe(1)
      expect(disconnected.disconnected[0]?.status).toBe('reconnect_required')
    } finally {
      await server.stop('SIGTERM', 3000)
      await composioMock.close()
      await isolation.cleanup()
    }
  }, 30_000)

  it('triggers a real connector write approval card with composio-write profile and executes mock GITHUB_CREATE_AN_ISSUE on approval', async () => {
    const isolation = await createIsolation()
    const scenarioPath = join(isolation.root, 'scenario.json')
    const dumpPath = join(isolation.root, 'dump.json')
    const gatewayLogPath = join(isolation.root, 'gateway.log')
    const wireLogPath = join(isolation.root, 'wire.log')

    const vaultKeysPath = await provisionTempVaultKeys(isolation.root)
    const composioMock = await startComposioFuzzMock()
    const proxyPort = await allocateFreePort()
    const opsPort = await allocateFreePort()
    const proxyOrigin = `http://127.0.0.1:${proxyPort}`
    const opsToken = randomBytes(16).toString('base64url')

    await writeScenarioAtomically(scenarioPath, buildFuzzScenario('composio-write').scenario)

    const server = await startIsolatedServer(isolation, 'http://127.0.0.1:9000', {
      routerEnabled: true,
      workerSlots: 2,
      localMode: true,
      composioBrokerUrl: composioMock.brokerUrl,
      vaultKeysPath,
      ops: { port: opsPort, token: opsToken, publicOrigin: proxyOrigin },
      fakeAgy: { scenarioPath, dumpPath, gateDir: isolation.gateDir },
      fakeWireLog: wireLogPath,
    })

    const authHeaders = {
      Authorization: 'Bearer ' + server.authToken,
      'Content-Type': 'application/json',
    }
    const state: SandboxState = {
      runId: 'composio-write-test-run',
      mode: 'fake-agy',
      pid: process.pid,
      startedAtMs: Date.now(),
      gatewayUrl: server.url,
      authToken: server.authToken,
      opsPort,
      opsToken,
      proxyPort,
      proxyOrigin,
      distDir: join(isolation.root, 'dist'),
      scenarioPath,
      gateDir: isolation.gateDir,
      gatewayLogPath,
      wireLogPath,
      lastGateName: null,
      lastLogOffset: 0,
      composioBrokerUrl: composioMock.brokerUrl,
      composioControlUrl: composioMock.controlUrl,
      composioControlToken: composioMock.controlToken,
    }

    try {
      const gh = await connectComposioAccount(state, {
        toolkit: 'github',
        alias: 'Fuzz GitHub',
        grantWrites: true,
      })
      expect(gh.status).toBe('ready')
      expect(gh.grantedWriteTools).toContain('GITHUB_CREATE_AN_ISSUE')

      const send = await fetch(`${server.url}/api/primary/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ localId: randomUUID(), text: '在 moka/hachimi-demo 创建一个测试 Issue' }),
      })
      expect(send.status).toBe(200)

      const pendingPerm = await vi.waitFor(async () => {
        const res = await fetch(`${server.url}/api/primary/bootstrap?limit=50&taskLimit=20`, { headers: authHeaders })
        const boot = primaryBootstrapSchema.parse(await res.json())
        const perm = boot.pendingPermissions.find((p) => p.status === 'pending')
        expect(perm).toBeDefined()
        return perm!
      }, { timeout: 10_000 })

      expect(pendingPerm.targetSummary).toContain('Fuzz GitHub')
      expect(composioMock.mock.executions.filter((e) => e.toolSlug === 'GITHUB_CREATE_AN_ISSUE')).toHaveLength(0)

      const allowOpt = pendingPerm.options.find((o) => o.kind === 'allow_once') ?? pendingPerm.options[0]!
      const resolve = await fetch(`${server.url}/api/permissions/${pendingPerm.id}/resolve`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ outcome: 'selected', optionId: allowOpt.optionId }),
      })
      expect(resolve.status).toBe(200)

      await vi.waitFor(async () => {
        expect(composioMock.mock.executions.some((e) => e.toolSlug === 'GITHUB_CREATE_AN_ISSUE' && e.ok)).toBe(true)
        expect(composioMock.mock.world.githubIssues.some((i) => i.title === 'Fuzz Sandbox Connector Write Approval')).toBe(true)
      }, { timeout: 10_000 })
    } finally {
      await server.stop('SIGTERM', 3000)
      await composioMock.close()
      await isolation.cleanup()
    }
  }, 25_000)
})
