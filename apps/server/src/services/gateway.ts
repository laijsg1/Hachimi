import { dirname, join, resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { projectMessageV1 } from '@hachimi/protocol'
import type { PermissionDecision } from '@hachimi/protocol'
import { waitForExecutor } from '../acp/executor-socket.ts'
import { AgyAcpExecutor } from '../acp/agy-acp-executor.ts'
import { ensureLocalAgyProfile } from '../acp/local-profile.ts'
import { agyAcpArgs } from '../acp/process-launcher.ts'
import type { LaunchOptions } from '../acp/process-launcher.ts'
import { scopedWorkerArgs } from '../acp/scoped-executor.ts'
import { waitForWorkerExit } from '../acp/worker-lifetime.ts'
import { openDatabase } from '../db/database.ts'
import { deletePushToken, registerPushToken, sweepSendingDeliveries } from '../db/outbox.ts'
import { claimGateway, getWorkerPaths, registerWorker, unregisterWorker } from '../db/runtime-state.ts'
import { createSession, getSession, getSnapshot, listMessages, listSessions } from '../db/sessions.ts'
import type { MessagePage } from '../db/sessions.ts'
import { sweepStaleEpoch } from '../db/turns.ts'
import { recoverPrimaryTasks } from '../db/steering.ts'
import { initializePrimary, memoryRevision } from '../db/workbench-state.ts'
import { heartbeatFromEnvironment } from '../proactive/heartbeat-config.ts'
import type { HeartbeatOptions } from '../proactive/heartbeat.ts'
import { apnsFromEnvironment } from '../push/apns-config.ts'
import type { ApnsClient } from '../push/apns.ts'
import { createOutboxWorker } from '../push/outbox-worker.ts'
import { readReport } from '../workspace/reports.ts'
import { createDesktopLease } from './desktop-lease.ts'
import { createDesktopMcpBridge, defaultDesktopMcpUrl } from './desktop-mcp-bridge.ts'
import { desktopOptions } from './gateway-desktop-options.ts'
import type { GatewayDesktopOptions } from './gateway-desktop-options.ts'
import { createAuth } from './auth.ts'
import type { AuthPrincipal } from './auth.ts'
import { createPairingService } from './pairing.ts'
import { agyAuthOptions, createAgyAuth } from './agy-auth.ts'
import type { AgyAuthOptions } from './agy-auth.ts'
import { createGatewayEvents } from './gateway-events.ts'
import { gatewayProactivity } from './gateway-proactivity.ts'
import { createGatewayGates } from './gateway-gates.ts'
import { createPermissionCoordinator } from './permission-coordinator.ts'
import { createTurnOrchestrator } from './turn-orchestrator.ts'
import { createPrimaryOrchestrator } from './primary-orchestrator.ts'
import { createWorkbench } from './workbench.ts'
import { createAttachmentStore } from './attachments.ts'
import { memoryContext, migrateWorkspaceMemory } from './memory-migration.ts'
import type { RouterModel } from './router-channel.ts'
import { socketRouterModel } from './router-model-socket.ts'
import { fakeRouterModel } from './router-channel.ts'
import { readCompletedVaultRestore, vaultStartup } from '../security/vault-maintenance.ts'
import { createVaultStore } from '../security/vault-store.ts'
import { createOutboundHttp } from '../security/outbound-http.ts'
import type { OutboundHttp } from '../security/outbound-http.ts'
import { gatewayApps, gatewayAppsOptions } from './gateway-apps.ts'
import type { GatewayAppsOptions } from './gateway-apps.ts'
import { createWorkbenchTools } from './workbench-tools.ts'
import { createMcpBroker } from './mcp-broker.ts'
import type { WorkerBrokerAccess } from './mcp-broker.ts'
import type { PermissionRequest, TurnV2 } from '@hachimi/protocol'
import { createMemoryBudget } from './memory-budget.ts'
import type { MemorySample } from './memory-budget.ts'

type GatewayOptions = GatewayDesktopOptions & GatewayAppsOptions & {
  path: string
  token: string
  launch: LaunchOptions
  gateDir?: string
  permissionLifetimeMs?: number
  routinePermissionLifetimeMs?: number
  apns?: ApnsClient
  heartbeat?: HeartbeatOptions
  resetHeartbeat?: boolean
  remindersEnabled?: boolean
  interactiveEnabled?: boolean
  dataDir?: string
  attachmentsVerified?: boolean
  workerSocket?: string
  routerSocket?: string
  workerSlots?: number
  isolated?: boolean
  routerEnabled?: boolean
  routerModel?: RouterModel
  memoryProbe?: () => MemorySample
  uploadQuota?: number
  vaultKeysPath?: string
  vaultOpsToken?: string
  brokerPort?: number
  brokerToolBudget?: number
  outbound?: OutboundHttp
  progressIntervalMs?: number
  workerBrokerAccess?: (task: TurnV2) => WorkerBrokerAccess
  localMode?: boolean
  localWorker?: boolean
  localAgyHome?: string
  publicOrigin?: string
  bindHost?: string
  opsPort?: number
  agyAuth?: AgyAuthOptions
}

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
  try {
    await Promise.all(getWorkerPaths(db).map(async (path) => {
      await waitForWorkerExit(path)
      unregisterWorker(db, path)
    }))
    await Promise.all([options.launch.executorSocket, options.workerSocket, options.desktopWorkerSocket]
      .flatMap((path) => path ? [waitForExecutor(path)] : []))
    if (options.localWorker) {
      await ensureLocalAgyProfile(localAgyHome ?? homedir())
      await mkdir(join(workspace, 'reports'), { recursive: true, mode: 0o750 })
    }
    primarySessionId = initializePrimary(db, Date.now())
    await migrateWorkspaceMemory(db, workspace)
    sweepStaleEpoch(db, runEpoch, Date.now())
    recoverPrimaryTasks(db, Date.now(), runEpoch)
    sweepSendingDeliveries(db)
  } catch (error) {
    releaseGateway()
    db.close()
    throw error
  }

  const shutdown = new AbortController()
  const events = createGatewayEvents()
  const gate = createGatewayGates(options.gateDir)
  const outbox = createOutboxWorker(db, options.apns, events.hasActiveApp)
  const executor = new AgyAcpExecutor(options.launch, (path) => registerWorker(db, path), (path) => unregisterWorker(db, path),
    async () => [
      ...await memoryContext(db, workspace, memoryRevision(db)),
      { name: 'reports', text: '若任务产出报告，请保存到工作区 reports/ 下的单层文件（.md、.txt、.json、.png），并在答复中使用 [报告](reports/文件名.md) 引用。路径中的空格请编码为 %20。' },
    ])
  const register = (path: string) => registerWorker(db, path)
  const unregister = (path: string) => unregisterWorker(db, path)
  const fake = Boolean(options.launch.fakeAgy)
  const desktopAutomationEnabled = Boolean(desktop && (fake || desktopBridge))
  const routingExecutor = options.routerEnabled && fake ? new AgyAcpExecutor({
    ...options.launch, executorSocket: undefined,
  }, register, unregister) : undefined
  const desktopExecutor = options.desktopWorkerSocket || desktopBridge ? new AgyAcpExecutor(
    options.desktopWorkerSocket ? { ...options.launch, executorSocket: options.desktopWorkerSocket } : options.launch,
    register, unregister,
  ) : undefined
  const routerModel = options.routerModel ?? (routingExecutor && fakeRouterModel(routingExecutor))
    ?? (options.routerSocket ? socketRouterModel(options.routerSocket) : undefined)
  const attachments = createAttachmentStore(db, resolve(options.dataDir ?? dirname(options.path)), options.uploadQuota)
  const testMemory: MemorySample = { hostMemAvailable: 16 * 1024 ** 3, cgroupAvailable: Infinity }
  const budget = createMemoryBudget({ maxPhysicalWorkerSlots: options.workerSlots ?? (options.localWorker ? 2 : undefined),
    probe: options.memoryProbe ?? (options.isolated || fake ? () => testMemory : undefined),
  })
  let permissionChanged: ((permission: PermissionRequest) => void) | undefined
  const permissions = createPermissionCoordinator(db, runEpoch, events, gate, shutdown.signal,
    options.permissionLifetimeMs ?? 3_600_000, outbox.wake, (permission) => permissionChanged?.(permission))
  const vault = createVaultStore(directory, options.vaultKeysPath)
  const outbound = options.outbound ?? createOutboundHttp()
  const broker = await createMcpBroker({ db, runEpoch, events, permissions, vault, port: options.brokerPort, toolBudget: options.brokerToolBudget,
    permissionLifetimeMs: options.permissionLifetimeMs, routinePermissionLifetimeMs: options.routinePermissionLifetimeMs, outbound, restoredBackup,
  }).catch((error: unknown) => {
    shutdown.abort()
    releaseGateway()
    db.close()
    throw error
  })
  const { apps, vaultOps } = await Promise.resolve().then(() =>
    gatewayApps({ db, vault, broker, outbound, events }, directory, options)).catch(async (error: unknown) => {
    shutdown.abort()
    await broker.close()
    releaseGateway()
    db.close()
    throw error
  })
  const scopedExecutor = options.workerSocket || options.localWorker ? new AgyAcpExecutor({
    ...options.launch, executorSocket: options.workerSocket,
    ...(options.localWorker && !options.workerSocket && {
      args: scopedWorkerArgs, home: localAgyHome ?? options.launch.home, localScope: { brokerPort: Number(new URL(broker.url).port) },
    }),
  }, register, unregister) : undefined
  const turns = createTurnOrchestrator({
    db, executor, desktop, events, gate, permissions, budget, shutdown: shutdown.signal, runEpoch, workspace, wakeOutbox: outbox.wake,
  })
  const primary = createPrimaryOrchestrator({
    db, sessionId: primarySessionId, epoch: runEpoch, events, permissions, shutdown: shutdown.signal, desktop, desktopBridge, desktopAutomationEnabled, workspace, defaultModel: options.launch.defaultModel,
    attachments, executor: scopedExecutor ?? executor, routerModel, workerEnabled: fake || Boolean(scopedExecutor),
    budget, fake, scopedReports: Boolean(scopedExecutor), desktopExecutor, broker, workerBrokerAccess: options.workerBrokerAccess, wakeOutbox: outbox.wake,
    permissionLifetimeMs: options.permissionLifetimeMs, routinePermissionLifetimeMs: options.routinePermissionLifetimeMs, progressIntervalMs: options.progressIntervalMs,
  })
  permissionChanged = primary.permissionChanged
  const workbench = createWorkbench({
    db, sessionId: primarySessionId, epoch: runEpoch, events, attachments, primary,
    vaultStatus: () => broker.vaultStatus().status, desktopEnabled: Boolean(desktop), desktopAutomationEnabled,
    attachmentsEnabled: Boolean(scopedExecutor && (options.attachmentsVerified ?? options.localWorker)) || (fake && !options.localWorker),
  })
  let proactive: ReturnType<typeof gatewayProactivity>
  try {
    proactive = gatewayProactivity({
      db, events, executor, primary, workspace, sessionId: primarySessionId, runEpoch, wake: outbox.wake, shutdown: shutdown.signal,
      remindersEnabled: options.remindersEnabled ?? true, heartbeatOptions: options.heartbeat, resetHeartbeat: options.resetHeartbeat ?? false,
    })
    broker.setWorkbenchTools(createWorkbenchTools(proactive, apps, primarySessionId, events))
    outbox.wake()
  } catch (error) {
    shutdown.abort()
    await broker.close()
    releaseGateway()
    db.close()
    throw error
  }

  const agyAuth = createAgyAuth(options.agyAuth ?? {}, options.launch, options.localMode === true, {
    budget, wake: primary.wake, active: auth.active, onConfig: primary.seedConfig,
    async reset() {
      await Promise.all([executor.retire(), routingExecutor?.retire(), scopedExecutor?.retire(), desktopExecutor?.retire()])
    },
  })
  function ensureConfig() {
    const { modelConfig, thoughtLevelConfig } = primary.config()
    if (!modelConfig || !thoughtLevelConfig) return agyAuth.probeConfig()
  }
  void ensureConfig()
  const pairing = createPairingService(db, options, async (id) => {
    auth.disconnect(id)
    desktop?.revoke(id)
    await agyAuth.revoked(id)
  })
  return {
    auth, agyAuth, pairing, desktop, workbench, broker, apps, vault: vaultOps,
    async workbenchCapabilities() { await ensureConfig(); return workbench.capabilities() },
    bindHost: options.bindHost ?? '127.0.0.1', opsPort: options.opsPort,
    authorizeVaultOps: (authorization: string | undefined) => vaultOpsAuth?.isAuthorized(authorization) ?? false,
    interactiveEnabled: options.interactiveEnabled ?? true,
    reminders: proactive.reminders, routines: proactive.routines, heartbeat: proactive.heartbeat,
    async report(name: string) {
      const sealed = /^sealed-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/u.exec(name)?.[1]
      if (!sealed) return readReport(workspace, name)
      const stored = await attachments.read(sealed)
      if (stored?.file.origin === 'report') return { bytes: stored.bytes, mediaType: stored.file.mediaType, fileName: stored.file.name }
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
      return sessionId === primarySessionId && (fake || scopedExecutor) ? projectMessageV1(workbench.post({ localId, text }).message)
        : turns.post(sessionId, localId, text)
    },
    cancel(sessionId: string) {
      if (sessionId === primarySessionId) return { result: 'primary' } as const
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
        const results = await Promise.allSettled([agyAuth.close(), proactive.close(), outbox.close(), executor.close(), routingExecutor?.close(), scopedExecutor?.close(), desktopExecutor?.close(), primary.close(), broker.close()])
        const failure = results.find((result) => result.status === 'rejected')
        if (failure) throw failure.reason
      } finally {
        await turns.idle()
        releaseGateway()
        db.close()
      }
    },
  }
}

export type Gateway = Awaited<ReturnType<typeof createGateway>>

export function gatewayOptions(env: NodeJS.ProcessEnv): GatewayOptions {
  const fakeAgy = env.FAKE_AGY_SCENARIO && env.FAKE_AGY_DUMP && env.FAKE_AGY_GATE_DIR
    ? { scenarioPath: env.FAKE_AGY_SCENARIO, dumpPath: env.FAKE_AGY_DUMP, gateDir: env.FAKE_AGY_GATE_DIR, toolBudget: env.FAKE_AGY_TOOL_BUDGET }
    : undefined
  const isolated = env.HACHIMI_ISOLATED === '1' || fakeAgy !== undefined
  const workspace = env.HACHIMI_WORKSPACE ?? process.cwd()
  const localMode = env.HACHIMI_LOCAL_MODE === '1'
  const localWorker = localMode && Boolean(env.HACHIMI_AGY) && !env.HACHIMI_EXECUTOR_SOCKET && !env.HACHIMI_WORKBENCH_EXECUTOR_SOCKET
  const bindHost = env.HACHIMI_BIND_HOST ?? '127.0.0.1'
  if (bindHost !== '127.0.0.1' && !(bindHost === '0.0.0.0' && localMode && env.HACHIMI_ALLOW_LAN === '1')) {
    throw new Error('HACHIMI_BIND_HOST 无效')
  }
  const opsPort = env.HACHIMI_OPS_PORT === undefined ? undefined : Number(env.HACHIMI_OPS_PORT)
  if (opsPort !== undefined && (!Number.isInteger(opsPort) || opsPort < 1 || opsPort > 65535)) throw new Error('HACHIMI_OPS_PORT 无效')
  const enabled = (value = 'true') => {
    if (value !== 'true' && value !== 'false') throw new Error('功能开关必须为 true 或 false')
    return value === 'true'
  }
  const lifetime = Number(env.HACHIMI_TEST_PERMISSION_TTL_MS)
  const routineLifetime = Number(env.HACHIMI_TEST_ROUTINE_PERMISSION_TTL_MS)
  const slots = Number(env.HACHIMI_MAX_WORKER_SLOTS ?? (localWorker ? 2 : 1))
  if (!Number.isSafeInteger(slots) || slots < 1) throw new Error('Worker 槽位数无效')
  const workerVerified = enabled(env.HACHIMI_WORKBENCH_WORKER_VERIFIED ?? 'false')
  const routerEnabled = enabled(env.HACHIMI_ROUTER_MODEL_COORDINATION ?? 'false')
  const multislotVerified = enabled(env.HACHIMI_WORKBENCH_MULTISLOT_VERIFIED ?? String(localWorker))
  const outbound = createOutboundHttp()
  const brokerPort = env.HACHIMI_BROKER_PORT === undefined ? undefined : Number(env.HACHIMI_BROKER_PORT)
  if (env.HACHIMI_BROKER_FIREWALL_STATE) {
    const applied = readFileSync(env.HACHIMI_BROKER_FIREWALL_STATE, 'utf8').trim()
    if (!brokerPort || String(brokerPort) !== applied) throw new Error('broker_firewall_port_mismatch')
  }
  return {
    localMode, bindHost, opsPort, agyAuth: agyAuthOptions(env),
    localWorker, localAgyHome: env.HACHIMI_AGY_HOME,
    publicOrigin: env.HACHIMI_PUBLIC_ORIGIN,
    ...gatewayAppsOptions(env),
    outbound, apns: apnsFromEnvironment(env, isolated, outbound),
    heartbeat: heartbeatFromEnvironment(env, workspace, isolated),
    resetHeartbeat: env.HACHIMI_HEARTBEAT_ENABLED === 'false',
    ...desktopOptions(env, enabled),
    remindersEnabled: enabled(env.HACHIMI_REMINDERS_ENABLED),
    interactiveEnabled: enabled(env.HACHIMI_INTERACTIVE_ENABLED),
    isolated,
    ...(isolated && env.HACHIMI_TEST_WORKER_MEMORY_BYTES && {
      memoryProbe: () => ({ hostMemAvailable: Number(env.HACHIMI_TEST_WORKER_MEMORY_BYTES), cgroupAvailable: Infinity }),
    }),
    uploadQuota: isolated && env.HACHIMI_TEST_UPLOAD_QUOTA_BYTES ? Number(env.HACHIMI_TEST_UPLOAD_QUOTA_BYTES) : undefined,
    dataDir: env.HACHIMI_DATA_DIR,
    vaultKeysPath: env.HACHIMI_VAULT_KEYS_PATH,
    vaultOpsToken: env.HACHIMI_VAULT_OPS_TOKEN,
    brokerPort,
    brokerToolBudget: env.HACHIMI_BROKER_TOOL_BUDGET === undefined ? undefined : Number(env.HACHIMI_BROKER_TOOL_BUDGET),
    workerSlots: multislotVerified || (isolated && !localWorker) ? slots : 1,
    attachmentsVerified: enabled(env.HACHIMI_WORKBENCH_ATTACHMENTS_VERIFIED ?? String(localWorker)),
    routerEnabled,
    workerSocket: workerVerified && env.HACHIMI_WORKBENCH_EXECUTOR_SOCKET !== env.HACHIMI_EXECUTOR_SOCKET
      ? env.HACHIMI_WORKBENCH_EXECUTOR_SOCKET : undefined,
    routerSocket: routerEnabled && env.HACHIMI_ROUTER_MODEL_SOCKET !== env.HACHIMI_EXECUTOR_SOCKET
      && env.HACHIMI_ROUTER_MODEL_SOCKET !== env.HACHIMI_WORKBENCH_EXECUTOR_SOCKET ? env.HACHIMI_ROUTER_MODEL_SOCKET : undefined,
    path: env.HACHIMI_DATABASE ?? 'hachimi.sqlite',
    token: env.HACHIMI_AUTH_TOKEN ?? '',
    gateDir: env.HACHIMI_TEST_GATE_DIR,
    routinePermissionLifetimeMs: isolated && Number.isSafeInteger(routineLifetime) && routineLifetime > 0 ? routineLifetime : undefined,
    progressIntervalMs: env.HACHIMI_WORKER_PROGRESS_INTERVAL_MS === undefined ? undefined : Number(env.HACHIMI_WORKER_PROGRESS_INTERVAL_MS),
    permissionLifetimeMs: fakeAgy && Number.isSafeInteger(lifetime) && lifetime > 0 && lifetime <= 3600000 ? lifetime : undefined,
    launch: {
      executable: env.HACHIMI_AGY ?? 'agy',
      args: agyAcpArgs,
      cwd: workspace,
      fakeAgy,
      stderrLogPath: env.HACHIMI_ACP_STDERR_LOG,
      executorSocket: isolated ? undefined : env.HACHIMI_EXECUTOR_SOCKET,
    },
  }
}
