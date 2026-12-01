import { gatewaySessionCache } from './gateway-session-cache.ts'
import type { GatewaySessionCache } from './gateway-session-cache.ts'
import { getModelUsageSummary } from './model-usage-summary.ts'
import { gatewayExecutor } from './gateway-executor.ts'
import { dirname, join, resolve } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { projectMessageV1 } from '@hachimi/protocol'
import type { ModelUsageQuery, PermissionDecision } from '@hachimi/protocol'
import { waitForExecutor } from '../acp/executor-socket.ts'
import { ensureLocalAgyProfile, ensureLocalWorkbenchHome, readWorkbenchPromptBody } from '../acp/local-profile.ts'
import { prepareProjectExecution } from '../acp/project-execution.ts'
import { findTaskThread } from '../db/task-threads.ts'
import { createTaskThreadOrchestrator } from './task-thread-orchestrator.ts'
import { WorkbenchError } from './workbench-error.ts'
import { scopedWorkerArgs } from '../acp/scoped-executor.ts'
import { waitForWorkerExit } from '../acp/worker-lifetime.ts'
import { interruptPendingModelUsage } from '../db/model-usage.ts'
import { openDatabase } from '../db/database.ts'
import { deletePushToken, registerPushToken, sweepSendingDeliveries } from '../db/outbox.ts'
import { claimGateway, getWorkerPaths, unregisterWorker } from '../db/runtime-state.ts'
import { createSession, getSession, getSnapshot, listMessages, listSessions } from '../db/sessions.ts'
import type { MessagePage } from '../db/sessions.ts'
import { sweepStaleEpoch } from '../db/turns.ts'
import { recoverPrimaryTasks } from '../db/steering.ts'
import { initializePrimary } from '../db/workbench-state.ts'
import { createOutboxWorker } from '../push/outbox-worker.ts'
import { readReport } from '../workspace/reports.ts'
import { createDesktopLease } from './desktop-lease.ts'
import { createDesktopMcpBridge, defaultDesktopMcpUrl } from './desktop-mcp-bridge.ts'
import { createAuth } from './auth.ts'
import type { AuthPrincipal } from './auth.ts'
import { createPairingService } from './pairing.ts'
import { createAgyAuth } from './agy-auth.ts'
import { createGatewayEvents } from './gateway-events.ts'
import { gatewayProactivity } from './gateway-proactivity.ts'
import { createGatewayGates } from './gateway-gates.ts'
import { createPermissionCoordinator } from './permission-coordinator.ts'
import { createTurnOrchestrator } from './turn-orchestrator.ts'
import { createPrimaryOrchestrator } from './primary-orchestrator.ts'
import { createWorkbench } from './workbench.ts'
import { createAttachmentStore } from './attachments.ts'
import { migrateWorkspaceMemory } from './memory-migration.ts'
import { createRouterCoordServer } from './router-coord-server.ts'
import { fixtureGatewayRouter, verifiedGatewayRouter } from './gateway-router.ts'
import { socketRouterModel } from './router-model-socket.ts'
import { readCompletedVaultRestore, vaultStartup } from '../security/vault-maintenance.ts'
import { createVaultStore } from '../security/vault-store.ts'
import { createOutboundHttp } from '../security/outbound-http.ts'
import { gatewayAmbient } from './gateway-ambient.ts'
import { gatewayApps } from './gateway-apps.ts'
import { createWorkbenchTools } from './workbench-tools.ts'
import { createMcpBroker } from './mcp-broker.ts'
import type { PermissionRequest } from '@hachimi/protocol'
import { createMemoryBudget } from './memory-budget.ts'
import type { MemorySample } from './memory-budget.ts'

import type { GatewayOptions } from './gateway-options.ts'

export { gatewayOptions } from './gateway-options.ts'

function isProcessRunning(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false
    throw error
  }
}

export async function createGateway(options: GatewayOptions) {
  if (!options.token || /\s/u.test(options.token)) throw new Error('HACHIMI_AUTH_TOKEN 无效')
  const vaultOpsAuth = options.vaultOpsToken ? createAuth(options.vaultOpsToken) : undefined
  if (options.vaultOpsToken === options.token) throw new Error('vault_ops_token_must_be_distinct')
  const desktop = options.desktop && createDesktopLease(options.desktop)
  const desktopBridge = options.desktop && options.desktopVerified
    ? createDesktopMcpBridge(options.desktopMcpUrl ?? defaultDesktopMcpUrl) : undefined
  const directory = resolve(options.dataDir ?? dirname(options.path))
  const { db, releaseGateway, restoredBackup } = vaultStartup(directory, () => {
    const restoredBackup = readCompletedVaultRestore(directory)
    const db = openDatabase(options.path)
    try {
      return { db, restoredBackup, releaseGateway: claimGateway(db, process.pid, isProcessRunning) }
    } catch (error) {
      db.close()
      throw error
    }
  })
  const auth = createAuth(options.token, db)
  const runEpoch = randomUUID()
  const workspace = resolve(options.launch.cwd)
  const localAgyHome = options.localAgyHome ? resolve(options.localAgyHome) : undefined
  let primarySessionId: string
  let sessionCache: GatewaySessionCache
  let workbenchHome: string | undefined
  let workbenchPromptBody: string | undefined
  try {
    await Promise.all(getWorkerPaths(db).map(async (path) => {
      await waitForWorkerExit(path)
      unregisterWorker(db, path)
    }))
    await Promise.all([options.launch.executorSocket, options.workerSocket, options.desktopWorkerSocket, options.projectSocket]
      .flatMap((path) => path ? [waitForExecutor(path)] : []))
    if (options.localWorker) {
      const sourceHome = localAgyHome ?? options.launch.home ?? homedir()
      await ensureLocalAgyProfile(sourceHome)
      if (!options.workerSocket) workbenchHome = await ensureLocalWorkbenchHome(directory, sourceHome)
      await mkdir(join(workspace, 'reports'), { recursive: true, mode: 0o750 })
    }
    if (options.localWorker || options.workerSocket) workbenchPromptBody = await readWorkbenchPromptBody()
    primarySessionId = initializePrimary(db, Date.now())
    await migrateWorkspaceMemory(db, workspace)
    sweepStaleEpoch(db, runEpoch, Date.now())
    recoverPrimaryTasks(db, Date.now(), runEpoch)
    sessionCache = await gatewaySessionCache(db, directory, options)
    await sessionCache.reset('gateway_start')
    interruptPendingModelUsage(db)
    sweepSendingDeliveries(db)
  } catch (error) {
    releaseGateway()
    db.close()
    throw error
  }

  const shutdown = new AbortController()
  const events = createGatewayEvents()
  const gate = createGatewayGates(options.gateDir)
  let ambient: ReturnType<typeof gatewayAmbient> | undefined
  const outbox = createOutboxWorker(db, options.apns, events.hasActiveApp, (id) => ambient?.pushLive(id) === true)
  const { executor, register, unregister, usageSink, createExecutor } = gatewayExecutor(db, options.launch, workspace)
  const fake = Boolean(options.launch.fakeAgy)
  const isolated = options.isolated || fake
  const desktopAutomationEnabled = Boolean(desktop && (fake || desktopBridge))
  const routerDisabled = process.env.HACHIMI_ROUTER_MODEL_COORDINATION === 'false' || options.routerCoordinationDisabled
  const desktopExecutor = options.desktopWorkerSocket || desktopBridge ? createExecutor(
    { ...options.launch, ...(options.desktopWorkerSocket && { executorSocket: options.desktopWorkerSocket }) },
  ) : undefined
  const executorSockets = [options.launch.executorSocket, options.workerSocket, options.desktopWorkerSocket, options.routerAcpSocket]
    .filter((path): path is string => Boolean(path))
  const externalRouter = routerDisabled ? undefined : options.routerModel
    ?? (options.routerSocket ? socketRouterModel(options.routerSocket, executorSockets) : undefined)
  const attachments = createAttachmentStore(db, resolve(options.dataDir ?? dirname(options.path)), options.uploadQuota)
  const testMemory: MemorySample = { hostMemAvailable: 16 * 1024 ** 3, cgroupAvailable: Infinity }
  const budget = createMemoryBudget({ maxPhysicalWorkerSlots: options.workerSlots ?? (options.localWorker ? 2 : undefined),
    probe: options.memoryProbe ?? (isolated ? () => testMemory : undefined),
  })
  let permissionChanged: ((permission: PermissionRequest) => void) | undefined
  const permissions = createPermissionCoordinator(db, runEpoch, events, gate, shutdown.signal,
    options.permissionLifetimeMs ?? 3_600_000, outbox.wake, (permission) => permissionChanged?.(permission))
  const vault = createVaultStore(directory, options.vaultKeysPath)
  const outbound = options.outbound ?? createOutboundHttp({ isolated, localMode: options.localMode })
  const broker = await createMcpBroker({ db, runEpoch, events, permissions, vault, port: options.brokerPort, toolBudget: options.brokerToolBudget,
    permissionLifetimeMs: options.permissionLifetimeMs, routinePermissionLifetimeMs: options.routinePermissionLifetimeMs, outbound, restoredBackup,
  }).catch((error: unknown) => {
    shutdown.abort()
    releaseGateway()
    db.close()
    throw error
  })
  const realRouter = !routerDisabled && !isolated && !externalRouter && options.routerVerified && options.routerEnabled !== false
    ? await verifiedGatewayRouter({
      executable: options.routerAcpSocket && options.launch.executable === 'agy' ? '/usr/local/bin/agy' : options.launch.executable,
      directory, sourceHome: localAgyHome ?? options.launch.home, registerProcess: register, unregisterProcess: unregister,
      workerMode: options.localWorker && options.localMode ? 'local' : options.workerSocket ? 'vps' : undefined,
      localMode: options.localMode && !isolated,
      socket: options.routerAcpSocket, port: options.routerCoordPort, brokerPort: Number(new URL(broker.url).port),
      reservedPorts: options.routerReservedPorts,
      model: options.routerModelPreference, thought: options.routerThoughtPreference,
      ...options.routerDiagnostics, usageSink,
    }, options.routerFingerprint, budget) : undefined
  const useFixtureRouter = !routerDisabled && options.routerEnabled && !externalRouter
  const fixtureRouter = options.launch.fakeAgy
    ? await fixtureGatewayRouter(directory, options.launch, budget, register, unregister, usageSink).catch(async (error: unknown) => {
      shutdown.abort()
      await broker.close()
      releaseGateway()
      db.close()
      throw error
    }) : undefined
  const inference = realRouter ?? fixtureRouter
  const foreground = realRouter ?? (useFixtureRouter ? fixtureRouter : undefined)
  const routerModel = externalRouter ?? foreground?.model
  const routerCoord = foreground?.coord ?? (externalRouter ? options.routerCoord ?? await createRouterCoordServer().catch(async (error: unknown) => {
    shutdown.abort()
    await Promise.all([broker.close(), inference?.channel.close(), inference?.coord.close()])
    releaseGateway()
    db.close()
    throw error
  }) : undefined)
  async function closeRouterCoord() {
    await Promise.all([routerCoord?.close(), inference?.coord !== routerCoord && inference?.coord.close()])
  }
  const { apps, vaultOps } = await Promise.resolve().then(() =>
    gatewayApps({ db, vault, broker, outbound, events }, directory, options)).catch(async (error: unknown) => {
    shutdown.abort()
    await Promise.all([broker.close(), inference?.channel.close(), closeRouterCoord()])
    releaseGateway()
    db.close()
    throw error
  })
  const brokerPort = Number(new URL(broker.url).port)
  const deniedProjectPorts = [options.gatewayPort, options.opsPort, routerCoord?.port].filter((port): port is number => Boolean(port))
  const scopedLaunch = await sessionCache.scopedLaunch(brokerPort, deniedProjectPorts).catch(async (error: unknown) => {
    shutdown.abort()
    await Promise.allSettled([broker.close(), inference?.channel.close(), closeRouterCoord(), outbox.close()])
    releaseGateway()
    db.close()
    throw error
  })
  const scopedExecutor = options.workerSocket || options.localWorker || fake ? createExecutor({
    ...options.launch, executorSocket: options.workerSocket, systemPromptAppend: workbenchPromptBody,
    scopedLaunch, remoteCache: sessionCache.supportsRemote(options.workerSocket), sessionCache: !options.workerSocket && (scopedLaunch || fake) ? sessionCache.local : undefined,
    ...(workbenchHome && {
      args: scopedWorkerArgs, home: workbenchHome, localScope: { brokerPort: Number(new URL(broker.url).port) },
    }),
  }) : undefined
  const projectExecution = await prepareProjectExecution({
    base: options.launch, roots: options.projectRoots, verified: options.projectVerified, runtime: options.projectRuntime,
    writableRuntime: options.projectRuntimeWrites, remoteSocket: options.projectSocket,
    localMode: options.localMode && !isolated,
    credentialHome: options.localWorker ? localAgyHome ?? options.launch.home ?? homedir() : undefined,
    brokerPort, cacheRoot: sessionCache.root,
    deniedPorts: deniedProjectPorts,
    protectedPaths: [
      directory, join(workspace, '.hachimi-worker'), join(localAgyHome ?? homedir(), '.gemini', 'antigravity-cli', 'conversations'),
      resolve(options.path), resolve(options.path) + '-wal', resolve(options.path) + '-shm',
      ...[options.vaultKeysPath, ...executorSockets, options.routerSocket, options.projectSocket].filter((path): path is string => Boolean(path)),
      '/etc/hachimi', '/var/lib/hachimi/gateway', '/var/lib/hachimi/router-credentials', '/var/lib/hachimi/router-state',
      '/run/hachimi-acp', '/run/hachimi-router',
      join(localAgyHome ?? homedir(), '.gemini', 'config'),
      join(localAgyHome ?? homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      join(localAgyHome ?? homedir(), '.gemini', 'antigravity-cli', 'settings.json'),
    ],
  }).catch(() => { process.stderr.write('项目执行隔离能力尚未启用\n'); return undefined })
  const projectExecutor = projectExecution && createExecutor({
    ...options.launch, systemPromptAppend: workbenchPromptBody ?? await readWorkbenchPromptBody(), projectLaunch: projectExecution.launch,
    sessionCache: options.projectSocket ? undefined : sessionCache.local, remoteCache: sessionCache.supportsRemote(options.projectSocket),
  })
  const workerEnabled = fake || Boolean(scopedExecutor)
  const attachmentsEnabled = Boolean(scopedExecutor && (options.attachmentsVerified ?? options.localWorker)) || (fake && !options.localWorker)
  let primary: ReturnType<typeof createPrimaryOrchestrator>
  const taskThreads = createTaskThreadOrchestrator({
    db, sessionId: primarySessionId, epoch: runEpoch, events, shutdown: shutdown.signal, attachmentsEnabled,
    workerEnabled: workerEnabled || Boolean(projectExecutor), desktopEnabled: desktopAutomationEnabled,
    channel: inference?.channel, projectDirectory: projectExecution?.directory,
    timeline: (message) => primary.threadAnchor(message),
    admitted: (result) => primary.threadAdmitted(result),
    stop: (...args) => primary.stop(...args),
  })
  const turns = createTurnOrchestrator({
    db, executor, desktop, events, gate, permissions, budget, shutdown: shutdown.signal, runEpoch, workspace, wakeOutbox: outbox.wake,
  })
  primary = createPrimaryOrchestrator({
    db, sessionId: primarySessionId, epoch: runEpoch, events, permissions, shutdown: shutdown.signal, desktop, desktopBridge, desktopAutomationEnabled, workspace, defaultModel: options.launch.defaultModel,
    attachments, executor: scopedExecutor ?? executor, routerModel, workerEnabled, threadHooks: taskThreads.hooks, projectExecution, projectExecutor,
    budget, fake, sessionCache, deterministicRouting: isolated, scopedReports: Boolean(options.workerSocket || options.localWorker), desktopExecutor, broker, workerBrokerAccess: options.workerBrokerAccess, wakeOutbox: outbox.wake,
    permissionLifetimeMs: options.permissionLifetimeMs, routinePermissionLifetimeMs: options.routinePermissionLifetimeMs,
    vault, memoryChannel: inference?.channel, routingChannel: foreground?.channel, memoryCredentials: [options.token, options.vaultOpsToken ?? ''],
    routerAvailable: foreground ? () => foreground.channel.available() : undefined,
    routerCoord, routerIntentVerifier: options.routerIntentVerifier ?? inference?.verifier, routerDeadlineMs: options.routerDeadlineMs,
  })
  permissionChanged = primary.permissionChanged
  const workbench = createWorkbench({
    db, sessionId: primarySessionId, epoch: runEpoch, events, attachments, primary, onMemoryChanged: sessionCache.contextChanged,
    vaultStatus: () => broker.vaultStatus().status, desktopEnabled: Boolean(desktop), desktopAutomationEnabled,
    attachmentsEnabled,
  })
  let proactive: ReturnType<typeof gatewayProactivity>
  try {
    proactive = gatewayProactivity({
      db, events, executor, primary, workspace, sessionId: primarySessionId, runEpoch, wake: outbox.wake, shutdown: shutdown.signal,
      remindersEnabled: options.remindersEnabled ?? true, heartbeatOptions: options.heartbeat, resetHeartbeat: options.resetHeartbeat ?? false,
    })
    broker.setWorkbenchTools(createWorkbenchTools(proactive, apps, primarySessionId, events))
  } catch (error) {
    shutdown.abort()
    await Promise.all([broker.close(), primary.close(), inference?.channel.close(), closeRouterCoord(), projectExecution?.close()])
    releaseGateway()
    db.close()
    throw error
  }

  const agyAuth = createAgyAuth(options.agyAuth ?? {}, options.launch, options.localMode === true, {
    budget, wake: primary.wake, active: auth.active,
    onConfig(config) { primary.seedConfig(config); taskThreads.resumeTitles() },
    revokeRouter: inference && (() => inference.channel.retire()),
    async reset() {
      await sessionCache.reset('agy_auth_changed')
      await Promise.all([inference?.channel.retire(), executor.retire(), scopedExecutor?.retire(), desktopExecutor?.retire(), projectExecutor?.retire()])
    },
  })
  sessionCache.setAuthGeneration(agyAuth.signedInGeneration)
  try {
    ambient = gatewayAmbient({ db, events, vault, outbound, sessionId: primarySessionId, composio: apps.composio,
      signal: shutdown.signal, wake: outbox.wake, quota: agyAuth.ambientUsage, channel: inference?.channel,
      credentials: [options.token, options.vaultOpsToken ?? ''],
      options: { ...options.ambient, activeHours: options.ambient?.activeHours ?? options.heartbeat?.activeHours },
    })
    outbox.wake()
  } catch (error) {
    shutdown.abort()
    await Promise.allSettled([agyAuth.close(), proactive.close(), outbox.close(), primary.close(), broker.close(), inference?.channel.close(), closeRouterCoord(), projectExecution?.close()])
    releaseGateway()
    db.close()
    throw error
  }
  function ensureConfig() {
    const { modelConfig } = primary.config()
    if (!modelConfig) return agyAuth.probeConfig()
  }
  void agyAuth.probeConfig()
  const pairing = createPairingService(db, options, async (id) => {
    auth.disconnect(id)
    desktop?.revoke(id)
    await agyAuth.revoked(id)
  })
  return {
    auth, agyAuth, pairing, desktop, workbench, taskThreads, broker, apps, ambient, vault: vaultOps,
    getModelUsageSummary(query: ModelUsageQuery) { return getModelUsageSummary(db, query) },
    async workbenchCapabilities(waitForModels = true) {
      const probe = ensureConfig()
      if (waitForModels) await probe
      return workbench.capabilities()
    },
    vpsProvision: options.vpsProvision,
    bindPort(port: number) {
      deniedProjectPorts.push(port)
      apps.bindLocalPort(port)
    },
    bindHost: options.bindHost ?? '127.0.0.1', opsPort: options.opsPort,
    authorizeVaultOps: (authorization: string | undefined) => vaultOpsAuth?.isAuthorized(authorization) ?? false,
    interactiveEnabled: options.interactiveEnabled ?? true,
    reminders: proactive.reminders, routines: proactive.routines, heartbeat: proactive.heartbeat,
    async report(name: string) {
      const sealed = /^sealed-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/u.exec(name)?.[1]
      if (!sealed) return readReport(workspace, name)
      const stored = await attachments.read(sealed)
      if (stored?.file.origin === 'report') return { bytes: stored.bytes, mediaType: stored.file.mediaType, fileName: stored.file.name, attachmentId: stored.file.id }
    },
    subscribe: events.subscribe,
    listSessions(changedSince: number) { return listSessions(db, changedSince) },
    createSession(title: string) {
      const session = createSession(db, title, Date.now())
      events.persistent({ type: 'session.updated', session })
      return session
    },
    snapshot(sessionId: string) { return getSnapshot(db, sessionId, Date.now(), runEpoch) },
    messages(sessionId: string, page: MessagePage) {
      if (getSession(db, sessionId)) return listMessages(db, sessionId, page)
    },
    async postMessage(sessionId: string, localId: string, text: string) {
      if (findTaskThread(db, sessionId)) throw new WorkbenchError(409, '请升级客户端并使用子任务消息接口')
      return sessionId === primarySessionId && (fake || scopedExecutor) ? projectMessageV1(workbench.post({ localId, text }).message)
        : turns.post(sessionId, localId, text)
    },
    cancel(sessionId: string) {
      if (sessionId === primarySessionId || findTaskThread(db, sessionId)) return { result: 'primary' } as const
      if (!getSession(db, sessionId)) return { result: 'missing' } as const
      const turnId = turns.cancel(sessionId)
      return turnId ? { result: 'cancelled', turnId } as const : { result: 'idle' } as const
    },
    resolvePermission(id: string, decision: PermissionDecision) { return permissions.resolve(id, decision) },
    registerPushToken(token: string, principal: AuthPrincipal) {
      if (!auth.active(principal.id)) return false
      registerPushToken(db, token, Date.now(), principal.kind === 'device' ? principal.id : null)
      return true
    },
    deletePushToken(token: string, principal: AuthPrincipal) {
      deletePushToken(db, token, principal.role === 'owner' ? undefined : principal.id)
    },
    async close() {
      if (shutdown.signal.aborted) return
      shutdown.abort()
      permissions.close()
      try {
        const results = await Promise.allSettled([agyAuth.close(), proactive.close(), ambient.close(), outbox.close(), executor.close(), scopedExecutor?.close(), desktopExecutor?.close(), projectExecutor?.close(), primary.close(), taskThreads.close(), broker.close(), inference?.channel.close(), closeRouterCoord()])
        const failure = results.find((result) => result.status === 'rejected')
        if (failure) throw failure.reason
      } finally {
        await Promise.all([turns.idle(), projectExecution?.close()])
        try { await sessionCache.reset('gateway_close') }
        finally {
          releaseGateway()
          db.close()
        }
      }
    },
  }
}

export type Gateway = Awaited<ReturnType<typeof createGateway>>
