import { gatewaySessionCache } from './gateway-session-cache.ts'
import type { GatewaySessionCache } from './gateway-session-cache.ts'
import { getModelUsageSummary } from './model-usage-summary.ts'
import { gatewayExecutor } from './gateway-executor.ts'
import { dirname, join, resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir, networkInterfaces } from 'node:os'
import { projectMessageV1 } from '@hachimi/protocol'
import type { ModelUsageQuery, PermissionDecision, SupportedLocale } from '@hachimi/protocol'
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
import {
  rebaseTakeoverWaitsEpoch, cancelTakeoverWait, expireStaleTakeoverWaits, findTakeoverWait, listActiveTakeoverWaits,
} from '../db/desktop-takeover.ts'
import type { ConsumeTakeoverResult, ExpireStaleTakeoverParams } from '../db/desktop-takeover.ts'
import { claimGateway, readDesktopControllerEpoch, getWorkerPaths, unregisterWorker } from '../db/runtime-state.ts'
import { createSession, getSession, getSnapshot, listMessages, listSessions } from '../db/sessions.ts'
import type { MessagePage } from '../db/sessions.ts'
import { sweepStaleEpoch } from '../db/turns.ts'
import { initializePrimary, saveUserLocale } from '../db/workbench-state.ts'
import { preserveWorkerCacheOnShutdown, reconcileWorkerSessionsOnStartup } from './worker-restart-recovery.ts'
import { createOutboxWorker } from '../push/outbox-worker.ts'
import { createPushRelayClient } from '../push/relay-client.ts'
import { readReport } from '../workspace/reports.ts'
import { createDesktopControlClient } from './desktop-control-client.ts'
import { createDesktopLease, desktopTarget } from './desktop-lease.ts'
import { createDesktopMcpBridge, defaultDesktopMcpUrl } from './desktop-mcp-bridge.ts'
import { createLocalDesktopDaemon, resolveLocalDesktopSocketPath } from './local-desktop-daemon.ts'
import { createAuth } from './auth.ts'
import type { AuthPrincipal } from './auth.ts'
import { createPairingService } from './pairing.ts'
import { createAgyAuth } from './agy-auth.ts'
import { createGatewayEvents } from './gateway-events.ts'
import { gatewayProactivity } from './gateway-proactivity.ts'
import { createGatewayGates } from './gateway-gates.ts'
import { createPermissionCoordinator } from './permission-coordinator.ts'
import { createTurnOrchestrator } from './turn-orchestrator.ts'
import { createWaitLauncher } from '../acp/wait-command.ts'
import { createPrimaryOrchestrator } from './primary-orchestrator.ts'
import { createWorkbench } from './workbench.ts'
import { createAttachmentStore } from './attachments.ts'
import { migrateWorkspaceMemory } from './memory-migration.ts'
import type { MemoryGuardChannel } from './memory-unlearn-guard.ts'
import { gatewayRouterRuntime } from './gateway-router-runtime.ts'
import { readCompletedVaultRestore, vaultStartup } from '../security/vault-maintenance.ts'
import { createVaultStore } from '../security/vault-store.ts'
import { createOutboundHttp } from '../security/outbound-http.ts'
import { createOutboundWs } from '../security/outbound-ws.ts'
import { createVoiceService } from './voice-session.ts'
import { gatewayAmbient } from './gateway-ambient.ts'
import { gatewayApps } from './gateway-apps.ts'
import { createPublicPageReader } from './public-page-reader.ts'
import { createWorkbenchTools } from './workbench-tools.ts'
import { createVpsUpdater } from './vps-updater.ts'
import { createMcpBroker } from './mcp-broker.ts'
import type { PermissionRequest } from '@hachimi/protocol'
import { createMemoryBudget, defaultRouterReserveMiB, sampleProcessRssBytes } from './memory-budget.ts'
import type { MemorySample } from './memory-budget.ts'

import type { GatewayOptions } from './gateway-options.ts'

export type GatewayRuntimeTopology = {
  routerResident: boolean
  microChannel: boolean
  ambientIngest: boolean
  workerEnabled: boolean
  projectExecutorReady: boolean
  isolated: boolean
}

export { gatewayOptions } from './gateway-options.ts'

function isProcessRunning(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false
    if (error instanceof Error && 'code' in error && error.code === 'EPERM') return true
    throw error
  }
}

function collectLocalInterfaceHosts(): string[] {
  const hosts = new Set<string>()
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      const addr = entry.address.split('%', 1)[0]?.toLowerCase()
      if (addr) hosts.add(addr)
    }
  }
  return [...hosts]
}

function loopbackUrlPort(raw?: string) {
  if (!raw) return undefined
  const url = URL.parse(raw)
  if (!url) return undefined
  const host = url.hostname.replace(/^\[|\]$/gu, '').toLowerCase()
  const loopback = host === 'localhost' || host.endsWith('.localhost')
    || host === '::1' || host === '0:0:0:0:0:0:0:1' || host === '::ffff:127.0.0.1'
    || (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(host) && host.split('.').every((part) => Number(part) <= 255))
  if (!loopback) return undefined
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : url.protocol === 'http:' ? 80 : 0))
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined
}

export async function createGateway(options: GatewayOptions) {
  if (!options.token || /\s/u.test(options.token)) throw new Error('HACHIMI_AUTH_TOKEN 无效')
  const vaultOpsAuth = options.vaultOpsToken ? createAuth(options.vaultOpsToken) : undefined
  if (options.vaultOpsToken === options.token) throw new Error('vault_ops_token_must_be_distinct')
  const nowFn = options.now ?? options.ambient?.now ?? Date.now
  const fake = Boolean(options.launch.fakeAgy)
  const isolated = Boolean(options.isolated || fake)
  const localDesktopEnabled = options.localDesktop ?? Boolean(options.localMode && !isolated && !options.desktop)
  const directory = resolve(options.dataDir ?? dirname(options.path))
  const shutdown = new AbortController()
  const events = createGatewayEvents()
  let desktop: ReturnType<typeof createDesktopLease> | undefined
  const desktopStateDir = localDesktopEnabled ? join(directory, 'desktop-daemon') : undefined
  const desktopSocketPath = desktopStateDir ? resolveLocalDesktopSocketPath(desktopStateDir) : undefined
  const desktopSocketDir = desktopSocketPath ? dirname(desktopSocketPath) : undefined
  const localDaemon = localDesktopEnabled && desktopStateDir && desktopSocketPath
    ? createLocalDesktopDaemon({
      socketPath: desktopSocketPath,
      stateDir: desktopStateDir,
      executablePath: options.localDesktopExecutable,
      isolated,
      lazyBrowser: true,
      onReady: () => {
        void desktop?.startDaemonSync(shutdown.signal)
      },
    })
    : undefined
  const desktopBridge = localDaemon
    ? localDaemon.bridge
    : (options.desktop && options.desktopVerified
      ? createDesktopMcpBridge(options.desktopMcpUrl ?? defaultDesktopMcpUrl) : undefined)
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
  const desktopControl = localDaemon
    ? localDaemon.control
    : (desktopBridge ? createDesktopControlClient(options.desktopMcpUrl ?? defaultDesktopMcpUrl) : undefined)
  const effectiveDesktopTarget = options.desktop ?? (localDaemon ? desktopTarget('127.0.0.1:5901') : undefined)
  desktop = effectiveDesktopTarget && createDesktopLease(effectiveDesktopTarget, {
    control: desktopControl, controllerEpoch: readDesktopControllerEpoch(db),
    transport: localDaemon ? 'screencast' : 'vnc',
    onStateChanged: revision => events.ephemeral({ type: 'desktop.updated', revision }),
    onRebaseWaits: params => rebaseTakeoverWaitsEpoch(db, params),
    onExpireWaits: params => expireStaleTakeoverWaits(db, params),
  })
  const vault = createVaultStore(directory, options.vaultKeysPath)
  const memoryCredentials = [options.token, options.vaultOpsToken ?? '']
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
    primarySessionId = initializePrimary(db, nowFn())
    await migrateWorkspaceMemory(db, workspace, vault, memoryCredentials)
    sweepStaleEpoch(db, runEpoch, nowFn())
    sessionCache = await gatewaySessionCache(db, directory, options)
    await reconcileWorkerSessionsOnStartup({
      db, sessionCache, workspace, runEpoch, fake: Boolean(options.launch.fakeAgy), restoredBackup,
    })
    interruptPendingModelUsage(db)
    sweepSendingDeliveries(db)
  } catch (error) {
    releaseGateway()
    db.close()
    throw error
  }

  const gate = createGatewayGates(options.gateDir)
  let ambient: ReturnType<typeof gatewayAmbient> | undefined
  const outbound = options.outbound ?? createOutboundHttp({ isolated, localMode: options.localMode })
  const apnsClient = options.apns
    ?? (isolated ? undefined
      : options.pushDisabled ? 'disabled' as const
        : options.pushRelayUrl ? createPushRelayClient({
          db,
          vault,
          outbound,
          relayUrl: options.pushRelayUrl,
          registrationToken: options.pushRelayRegistrationToken,
        }) : undefined)
  const outbox = createOutboxWorker(db, apnsClient, events.hasActiveApp, (id) => ambient?.pushLive(id) === true, options.outbox?.now)
  const { executor, register, unregister, usageSink, createExecutor, activeWorkerPids } = gatewayExecutor(
    db, options.launch, workspace, options.workerDiagnostics?.observePrompt,
  )
  const desktopAutomationEnabled = Boolean(desktop && (fake || desktopBridge))
  const desktopExecutor = options.desktopWorkerSocket || (!localDesktopEnabled && !(options.localMode && !isolated) && desktopBridge)
    ? createExecutor({ ...options.launch, ...(options.desktopWorkerSocket && { executorSocket: options.desktopWorkerSocket }) })
    : undefined
  const attachments = createAttachmentStore(db, resolve(options.dataDir ?? dirname(options.path)), options.uploadQuota)
  const testMemory: MemorySample = { hostMemAvailable: 16 * 1024 ** 3, cgroupAvailable: Infinity }
  const activeRouterPids = new Set<number>()
  const budget = createMemoryBudget({ maxPhysicalWorkerSlots: options.workerSlots,
    probe: options.memoryProbe ?? (isolated ? () => testMemory : undefined),
    routerBytes: (options.routerResidentReserveMiB ?? defaultRouterReserveMiB) * 1024 ** 2,
    activeRouterRss: isolated || options.memoryProbe ? undefined : () => sampleProcessRssBytes([...activeRouterPids]),
    activeWorkerRss: isolated ? undefined : () => sampleProcessRssBytes([...activeWorkerPids]),
  })
  let permissionChanged: ((permission: PermissionRequest) => void) | undefined
  const permissions = createPermissionCoordinator(db, runEpoch, events, gate, shutdown.signal,
    options.permissionLifetimeMs ?? 3_600_000, outbox.wake, (permission) => permissionChanged?.(permission), options.outbox?.now)
  const outboundWs = options.outboundWs ?? createOutboundWs({ isolated, localMode: options.localMode })
  const voice = createVoiceService({
    db,
    vault,
    outbound,
    outboundWs,
    sttBrokerUrl: options.sttBrokerUrl,
    sttBrokerRegistrationToken: options.sttBrokerRegistrationToken,
    testOrigins: options.voiceTestOrigins,
  })
  let memoryGuardChannel: MemoryGuardChannel | undefined
  const broker = await createMcpBroker({ db, onMemoryChanged: sessionCache.contextChanged, memoryCredentials, runEpoch, events, permissions, vault, port: options.brokerPort,
    memoryChannel: () => memoryGuardChannel, shutdown: shutdown.signal,
    permissionLifetimeMs: options.permissionLifetimeMs, routinePermissionLifetimeMs: options.routinePermissionLifetimeMs, outbound, restoredBackup,
    recallObserver: options.recallObserver, semanticTimeZone: options.semanticTimeZone,
  }).catch((error: unknown) => {
    shutdown.abort('shutdown')
    releaseGateway()
    db.close()
    throw error
  })
  const { executorSockets, inference, foreground, routerCachePlatform, routerModel, routerCoord, closeRouter } = await gatewayRouterRuntime({
    trackRouterPid(pid) { activeRouterPids.add(pid); return () => { activeRouterPids.delete(pid) } },
    options, directory, localAgyHome, isolated: Boolean(isolated), sessionCache, brokerPort: Number(new URL(broker.url).port),
    budget, usageSink, register, unregister,
  }).catch(async (error: unknown) => {
    shutdown.abort('shutdown')
    await broker.close()
    releaseGateway()
    db.close()
    throw error
  })
  memoryGuardChannel = foreground?.microChannel ?? inference?.microChannel
  const { apps, vaultOps } = await Promise.resolve().then(() =>
    gatewayApps({ db, vault, broker, outbound, events }, directory, options)).catch(async (error: unknown) => {
    shutdown.abort('shutdown')
    await Promise.all([broker.close(), closeRouter()])
    releaseGateway()
    db.close()
    throw error
  })
  const brokerPort = Number(new URL(broker.url).port)
  const deniedProjectPorts = [...new Set([
    options.gatewayPort, options.opsPort, routerCoord?.port,
    loopbackUrlPort(options.composioBrokerUrl), loopbackUrlPort(options.pushRelayUrl),
  ].filter((port): port is number => Boolean(port)))]
  const localDeniedHosts = localDaemon ? collectLocalInterfaceHosts() : []
  if (localDaemon) {
    void localDaemon.updateDeniedPorts([brokerPort, ...deniedProjectPorts], localDeniedHosts)
  }
  const sourceHome = localAgyHome ?? options.launch.home ?? homedir()
  const protectedPaths = [
    directory, ...(desktopStateDir ? [desktopStateDir] : []),
    ...(desktopSocketDir && desktopSocketDir !== desktopStateDir ? [desktopSocketDir] : []),
    join(workspace, '.hachimi-worker'), join(sourceHome, '.gemini', 'antigravity-cli', 'conversations'),
    resolve(options.path), resolve(options.path) + '-wal', resolve(options.path) + '-shm',
    ...[options.vaultKeysPath, options.apnsKeyPath, ...executorSockets, options.routerSocket, options.projectSocket, options.updaterSocket].filter((path): path is string => Boolean(path)),
    '/etc/hachimi', '/var/lib/hachimi/gateway', '/var/lib/hachimi/updater', '/var/lib/hachimi/router-credentials', '/var/lib/hachimi/router-state',
    '/run/hachimi-acp', '/run/hachimi-router', '/run/hachimi-updater',
    join(sourceHome, '.gemini', 'config'),
    join(sourceHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    join(sourceHome, '.gemini', 'antigravity-cli', 'settings.json'),
  ]
  const scopedLaunch = await sessionCache.scopedLaunch(brokerPort, deniedProjectPorts, protectedPaths).catch(async (error: unknown) => {
    shutdown.abort('shutdown')
    await Promise.allSettled([broker.close(), closeRouter(), outbox.close()])
    releaseGateway()
    db.close()
    throw error
  })
  const scopedExecutor = options.workerSocket || options.localWorker || fake ? createExecutor({
    ...options.launch, executorSocket: options.workerSocket, systemPromptAppend: workbenchPromptBody,
    preferredMode: isolated ? options.launch.preferredMode : 'auto',
    scopedLaunch, remoteCache: sessionCache.supportsRemote(options.workerSocket), sessionCache: !options.workerSocket && (scopedLaunch || fake) ? sessionCache.local : undefined,
    ...(workbenchHome
      ? { args: scopedWorkerArgs, home: workbenchHome, localScope: { brokerPort, workspace } }
      : !options.workerSocket && fake ? { brokerPort } : {}),
  }) : undefined
  const projectExecution = await prepareProjectExecution({
    base: options.launch, roots: options.projectRoots, verified: options.projectVerified, runtime: options.projectRuntime,
    writableRuntime: options.projectRuntimeWrites, remoteSocket: options.projectSocket,
    localMode: options.localMode && !isolated,
    credentialHome: options.localWorker ? sourceHome : undefined,
    brokerPort, cacheRoot: sessionCache.root,
    deniedPorts: deniedProjectPorts,
    protectedPaths,
  }).catch(() => { process.stderr.write('项目执行隔离能力尚未启用\n'); return undefined })
  const projectExecutor = projectExecution && createExecutor({
    ...options.launch, systemPromptAppend: workbenchPromptBody ?? await readWorkbenchPromptBody(), projectLaunch: projectExecution.launch,
    preferredMode: isolated ? options.launch.preferredMode : 'auto',
    sessionCache: options.projectSocket ? undefined : sessionCache.local, remoteCache: sessionCache.supportsRemote(options.projectSocket),
  })
  const workerEnabled = fake || Boolean(scopedExecutor)
  const attachmentsEnabled = Boolean(scopedExecutor && (options.attachmentsVerified ?? options.localWorker)) || (fake && !options.localWorker)
  let primary: ReturnType<typeof createPrimaryOrchestrator>
  const taskThreads = createTaskThreadOrchestrator({
    nudgeMemory: id => primary.nudgeMemory(id),
    db, sessionId: primarySessionId, epoch: runEpoch, events, shutdown: shutdown.signal, attachmentsEnabled,
    workerEnabled: workerEnabled || Boolean(projectExecutor), desktopEnabled: desktopAutomationEnabled,
    channel: inference?.microChannel, projectDirectory: projectExecution?.directory,
    projectRoots: projectExecution?.roots,
    timeline: (message) => primary.threadAnchor(message),
    admitted: (result) => primary.threadAdmitted(result),
    stop: (...args) => primary.stop(...args),
    now: nowFn,
  })
  const turns = createTurnOrchestrator({
    db, executor, desktop, events, gate, permissions, budget, shutdown: shutdown.signal, runEpoch, workspace, wakeOutbox: outbox.wake,
  })
  if (process.platform === 'linux' && options.workerSocket) {
    const socketDir = dirname(options.workerSocket)
    const missing = ['development.sock', 'tools.sock'].filter((name) => !existsSync(join(socketDir, name)))
    if (missing.length > 0) {
      process.stderr.write(`警告：未检测到独立等待执行 socket（${missing.map((name) => join(socketDir, name)).join(', ')}），请确认 systemd 单元 hachimi-development.socket / hachimi-tools.socket 已安装并启用。\n`)
    }
  }
  primary = createPrimaryOrchestrator({
    launchWait: createWaitLauncher({ projectSocket: options.projectSocket, workerSocket: options.workerSocket,
      scopedLaunch, projectLaunch: projectExecution?.launch,
      workspace, projectRoots: projectExecution?.roots }),
    db, sessionId: primarySessionId, epoch: runEpoch, events, permissions, shutdown: shutdown.signal, desktop, desktopBridge, desktopAutomationEnabled, workspace, defaultModel: options.launch.defaultModel,
    attachments, executor: scopedExecutor ?? executor, routerModel, workerEnabled, threadHooks: taskThreads.hooks, projectExecution, projectExecutor,
    budget, fake, sessionCache, deterministicRouting: isolated, scopedReports: Boolean(options.workerSocket || options.localWorker), desktopExecutor, broker, workerBrokerAccess: options.workerBrokerAccess, wakeOutbox: outbox.wake,
    permissionLifetimeMs: options.permissionLifetimeMs, routinePermissionLifetimeMs: options.routinePermissionLifetimeMs,
    permissionChannel: !isolated || routerModel ? foreground?.microChannel ?? inference?.microChannel : undefined,
    vault, memoryChannel: inference?.microChannel, routingChannel: foreground?.microChannel, memoryCredentials,
    routerCachePlatform, routerAvailable: foreground ? () => foreground.channel.available() : undefined,
    routerCoord, routerIntentVerifier: options.routerIntentVerifier ?? inference?.verifier, routerDeadlineMs: options.routerDeadlineMs,
    recallObserver: options.recallObserver, failureObserver: options.failureObserver, memoryPipelineObserver: options.memoryPipelineObserver,
    now: nowFn,
    semanticNow: options.semanticNow, semanticTimeZone: options.semanticTimeZone,
    onAmbientChanged: sessionCache.ambientChanged,
  })
  permissionChanged = primary.permissionChanged
  const workbench = createWorkbench({
    db, sessionId: primarySessionId, epoch: runEpoch, events, attachments, primary,
    now: nowFn,
    onMemoryChanged: sessionCache.contextChanged,
    onAmbientChanged: () => {
      sessionCache.ambientChanged()
      events.persistent({ type: 'ambient.updated' })
    },
    onForgetSweep: () => primary.wakeMemory(),
    vaultStatus: () => broker.vaultStatus().status, vault, memoryCredentials, desktopEnabled: Boolean(desktop), desktopAutomationEnabled,
    attachmentsEnabled,
  })
  let proactive: ReturnType<typeof gatewayProactivity>
  try {
    proactive = gatewayProactivity({
      db, events, executor, primary, workspace, sessionId: primarySessionId, runEpoch, wake: outbox.wake, shutdown: shutdown.signal,
      remindersEnabled: options.remindersEnabled ?? true, heartbeatOptions: options.heartbeat, resetHeartbeat: options.resetHeartbeat ?? false,
    })
  } catch (error) {
    shutdown.abort('shutdown')
    await Promise.all([broker.close(), primary.close(), closeRouter(), projectExecution?.close()])
    releaseGateway()
    db.close()
    throw error
  }

  const agyAuth = createAgyAuth(options.agyAuth ?? {}, options.launch, options.localMode === true, {
    budget, preemptMaintenance: primary.preemptMaintenance, wake: primary.wake, active: auth.active,
    onConfig(config, observedAtMs) { primary.seedConfig(config, observedAtMs); taskThreads.resumeTitles() },
    revokeRouter: inference && (async () => { await inference.invalidate(undefined, 'router_identity_changed'); await inference.retire() }),
    async reset() {
      primary.waits.invalidate()
      const retirement = Promise.all([inference?.retire(), executor.retire(), scopedExecutor?.retire(), desktopExecutor?.retire(), projectExecutor?.retire()])
      await sessionCache.reset('agy_auth_changed', retirement)
    },
  })
  sessionCache.setAuthGeneration(agyAuth.signedInGeneration)
  const vpsUpdater = options.updaterSocket ? createVpsUpdater({
    socketPath: options.updaterSocket,
    db,
    runEpoch,
    primarySessionId,
    shutdown: shutdown.signal,
    onTimelineMessage(message) {
      events.persistent({ type: 'message.created', message })
      if (message.sessionId !== primarySessionId) {
        taskThreads.hooks.publish(message.sessionId)
      } else {
        const session = getSession(db, primarySessionId)
        if (session) events.persistent({ type: 'session.updated', session })
      }
      outbox.wake()
    },
  }) : undefined
  try {
    ambient = gatewayAmbient({ db, events, vault, outbound, sessionId: primarySessionId, composio: apps.composio,
      signal: shutdown.signal, wake: outbox.wake, quota: agyAuth.ambientUsage, channel: inference?.microChannel,
      credentials: [options.token, options.vaultOpsToken ?? ''],
      onChanged: sessionCache.ambientChanged, options: { ...options.ambient, now: options.ambient?.now ?? options.now, activeHours: options.ambient?.activeHours ?? options.heartbeat?.activeHours },
    })
    broker.setWorkbenchTools(createWorkbenchTools(proactive, apps, primarySessionId, events, ambient,
      createPublicPageReader(outbound, vault, [options.token, options.vaultOpsToken ?? '']), vpsUpdater))
    outbox.wake()
    vpsUpdater?.reconcileOnStartup()
  } catch (error) {
    shutdown.abort('shutdown')
    await Promise.allSettled([agyAuth.close(), proactive.close(), outbox.close(), primary.close(), broker.close(), closeRouter(), projectExecution?.close()])
    releaseGateway()
    db.close()
    throw error
  }
  function ensureConfig() {
    const { modelConfig } = primary.config()
    if (!modelConfig) return agyAuth.probeConfig()
  }
  void agyAuth.probeConfig()
  if (!localDaemon) void desktop?.startDaemonSync(shutdown.signal)
  const desktopTakeover = desktop ? {
    listWaits: (now = Date.now()) => listActiveTakeoverWaits(db, now),
    findWait: (waitId: string) => findTakeoverWait(db, waitId),
    reconcileWaits: (params: ExpireStaleTakeoverParams) => expireStaleTakeoverWaits(db, params),
    cancelWait: (waitId: string, now = Date.now()) => {
      const cancelled = cancelTakeoverWait(db, waitId, now)
      if (cancelled) desktop.notifyWaitsChanged()
      return cancelled
    },
    resumeWait: (params: {
      waitId: string
      scopeId: string
      daemonInstanceId: string
      browserEpoch: number
      scopeIncarnation: number
      windowAlive: boolean
    }): { ok: true; turnId: string } | Extract<ConsumeTakeoverResult, { ok: false }> => primary.resumeTakeoverWait(params),
  } : undefined
  const pairing = createPairingService(db, options, async (id) => {
    auth.disconnect(id)
    desktop?.revoke(id)
    await agyAuth.revoked(id)
  })
  return {
    auth, agyAuth, pairing, desktop, desktopTakeover, workbench, taskThreads, broker, apps, ambient, voice,
    commandWaits: primary.waits,
    outbox: { flush: outbox.flush },
    tickMemoryIdle: () => primary.tickMemoryIdle(),
    runtimeTopology(): GatewayRuntimeTopology {
      return {
        routerResident: Boolean(routerCachePlatform),
        microChannel: Boolean(inference?.microChannel),
        ambientIngest: ambient.ingestEnabled,
        workerEnabled,
        projectExecutorReady: Boolean(projectExecutor),
        isolated,
      }
    },
    vault: {
      ...vaultOps,
      resetLockedStore() {
        const result = vaultOps.resetLockedStore()
        primary.waits.invalidate()
        void sessionCache.reset('key_loss').catch(() => undefined)
        return result
      },
    },
    getModelUsageSummary(query: ModelUsageQuery) { return getModelUsageSummary(db, query) },
    async workbenchCapabilities(waitForModels = true) {
      const probe = ensureConfig()
      if (waitForModels) await probe
      return workbench.capabilities()
    },
    desktopCapabilities() {
      if (!desktop) return undefined
      return desktop.transport === 'screencast'
        ? { transport: 'screencast' as const, nativeWindowSupported: false, browserMode: desktop.getBrowserMode() }
        : { transport: 'vnc' as const, nativeWindowSupported: false, browserMode: 'external' as const }
    },
    vpsUpdater,
    localMode: options.localMode === true,
    localDesktop: localDaemon && desktopStateDir && desktopSocketPath
      ? { stateDir: desktopStateDir, socketPath: desktopSocketPath, daemon: localDaemon }
      : undefined,
    protectedPaths,
    hasDesktopExecutor: Boolean(desktopExecutor),
    bindPort(port: number) {
      deniedProjectPorts.push(port)
      apps.bindLocalPort(port)
      void localDaemon?.updateDeniedPorts([brokerPort, ...deniedProjectPorts], localDeniedHosts)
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
    recordUserLocale(locale: SupportedLocale) { saveUserLocale(db, locale) },
    registerPushToken(token: string, principal: AuthPrincipal, locale?: SupportedLocale) {
      if (!auth.active(principal.id)) return false
      if (locale) saveUserLocale(db, locale)
      registerPushToken(db, token, Date.now(), principal.kind === 'device' ? principal.id : null, locale)
      return true
    },
    deletePushToken(token: string, principal: AuthPrincipal) {
      deletePushToken(db, token, principal.role === 'owner' ? undefined : principal.id)
    },
    async close() {
      if (shutdown.signal.aborted) return
      shutdown.abort('shutdown')
      voice.close()
      vpsUpdater?.close()
      desktop?.close()
      permissions.close()
      try {
        const results = await Promise.allSettled([agyAuth.close(), proactive.close(), ambient.close(), outbox.close(), executor.close(), scopedExecutor?.close(), desktopExecutor?.close(), projectExecutor?.close(), primary.close(), taskThreads.close(), broker.close(), closeRouter(), localDaemon?.close()])
        const failure = results.find((result) => result.status === 'rejected')
        if (failure) throw failure.reason
      } finally {
        await Promise.all([turns.idle(), projectExecution?.close()])
        try { await preserveWorkerCacheOnShutdown(sessionCache, 'gateway_close') }
        finally {
          releaseGateway()
          db.close()
        }
      }
    },
  }
}

export type Gateway = Awaited<ReturnType<typeof createGateway>>
