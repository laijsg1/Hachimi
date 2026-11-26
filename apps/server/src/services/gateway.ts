import { randomUUID } from 'node:crypto'
import type { PermissionDecision } from '@hachimi/protocol'
import { waitForExecutor } from '../acp/executor-socket.ts'
import { AgyAcpExecutor } from '../acp/agy-acp-executor.ts'
import { agyAcpArgs } from '../acp/process-launcher.ts'
import type { LaunchOptions } from '../acp/process-launcher.ts'
import { waitForWorkerExit } from '../acp/worker-lifetime.ts'
import { openDatabase } from '../db/database.ts'
import { deletePushToken, registerPushToken, sweepSendingDeliveries } from '../db/outbox.ts'
import { claimGateway, getWorkerPaths, registerWorker, unregisterWorker } from '../db/runtime-state.ts'
import { createSession, getSession, getSnapshot, listMessages, listSessions } from '../db/sessions.ts'
import type { MessagePage } from '../db/sessions.ts'
import { sweepStaleEpoch } from '../db/turns.ts'
import { assembleContext } from '../proactive/context-assembler.ts'
import { heartbeatFromEnvironment } from '../proactive/heartbeat-config.ts'
import type { HeartbeatOptions } from '../proactive/heartbeat.ts'
import { apnsFromEnvironment } from '../push/apns-config.ts'
import type { ApnsClient } from '../push/apns.ts'
import { createOutboxWorker } from '../push/outbox-worker.ts'
import { readReport } from '../workspace/reports.ts'
import { createDesktopLease, desktopTarget } from './desktop-lease.ts'
import { createAuth } from './auth.ts'
import { createGatewayEvents } from './gateway-events.ts'
import { gatewayProactivity } from './gateway-proactivity.ts'
import { createGatewayGates } from './gateway-gates.ts'
import { createPermissionCoordinator } from './permission-coordinator.ts'
import { createTurnOrchestrator } from './turn-orchestrator.ts'

type GatewayOptions = {
  path: string
  token: string
  launch: LaunchOptions
  gateDir?: string
  permissionLifetimeMs?: number
  apns?: ApnsClient
  heartbeat?: HeartbeatOptions
  resetHeartbeat?: boolean
  remindersEnabled?: boolean
  interactiveEnabled?: boolean
  desktop?: ReturnType<typeof desktopTarget>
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
  const auth = createAuth(options.token)
  const desktop = options.desktop && createDesktopLease(options.desktop)
  const db = openDatabase(options.path)
  let releaseGateway: (() => void) | undefined
  const runEpoch = randomUUID()
  try {
    releaseGateway = claimGateway(db, process.pid, isProcessRunning)
    await Promise.all(getWorkerPaths(db).map(async (path) => {
      await waitForWorkerExit(path)
      unregisterWorker(db, path)
    }))
    if (options.launch.executorSocket) await waitForExecutor(options.launch.executorSocket)
    sweepStaleEpoch(db, runEpoch, Date.now())
    sweepSendingDeliveries(db)
  } catch (error) {
    releaseGateway?.()
    db.close()
    throw error
  }

  const shutdown = new AbortController()
  const events = createGatewayEvents()
  const gate = createGatewayGates(options.gateDir)
  const workspace = options.launch.cwd
  const outbox = createOutboxWorker(db, options.apns, events.hasActiveApp)
  const executor = new AgyAcpExecutor(options.launch, (path) => registerWorker(db, path), (path) => unregisterWorker(db, path),
    async () => [
      ...await assembleContext(workspace),
      { name: 'reports', text: '若任务产出报告，请保存到工作区 reports/ 下的单层文件（.md、.txt、.json、.png），并在答复中使用 [报告](reports/文件名.md) 引用。路径中的空格请编码为 %20。' },
    ])
  const permissions = createPermissionCoordinator(db, runEpoch, events, gate, shutdown.signal,
    options.permissionLifetimeMs ?? 3_600_000, outbox.wake)
  const turns = createTurnOrchestrator({
    db, executor, desktop, events, gate, permissions, shutdown: shutdown.signal, runEpoch, workspace, wakeOutbox: outbox.wake,
  })
  let proactive: ReturnType<typeof gatewayProactivity>
  try {
    proactive = gatewayProactivity(db, events, executor, turns.defer, outbox.wake, shutdown.signal,
      options.remindersEnabled ?? true, options.heartbeat, options.resetHeartbeat ?? false)
    outbox.wake()
  } catch (error) {
    releaseGateway()
    db.close()
    throw error
  }

  return {
    auth, desktop,
    interactiveEnabled: options.interactiveEnabled ?? true,
    reminders: proactive.reminders,
    report(name: string) { return readReport(workspace, name) },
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
    postMessage: turns.post,
    cancel(sessionId: string) {
      if (!getSession(db, sessionId)) return { result: 'missing' } as const
      const turnId = turns.cancel(sessionId)
      return turnId ? { result: 'cancelled', turnId } as const : { result: 'idle' } as const
    },
    resolvePermission(id: string, decision: PermissionDecision) { return permissions.resolve(id, decision) },
    registerPushToken(token: string) { registerPushToken(db, token, Date.now()) },
    deletePushToken(token: string) { deletePushToken(db, token) },
    async close() {
      if (shutdown.signal.aborted) return
      shutdown.abort()
      permissions.close()
      try {
        const results = await Promise.allSettled([proactive.close(), outbox.close(), executor.close()])
        const failure = results.find((result) => result.status === 'rejected')
        if (failure) throw failure.reason
      } finally {
        await turns.idle()
        releaseGateway?.()
        db.close()
      }
    },
  }
}

export type Gateway = Awaited<ReturnType<typeof createGateway>>

export function gatewayOptions(env: NodeJS.ProcessEnv): GatewayOptions {
  const fakeAgy = env.FAKE_AGY_SCENARIO && env.FAKE_AGY_DUMP && env.FAKE_AGY_GATE_DIR
    ? { scenarioPath: env.FAKE_AGY_SCENARIO, dumpPath: env.FAKE_AGY_DUMP, gateDir: env.FAKE_AGY_GATE_DIR }
    : undefined
  const isolated = env.HACHIMI_ISOLATED === '1' || fakeAgy !== undefined
  const workspace = env.HACHIMI_WORKSPACE ?? process.cwd()
  const enabled = (value = 'true') => {
    if (value !== 'true' && value !== 'false') throw new Error('功能开关必须为 true 或 false')
    return value === 'true'
  }
  const lifetime = Number(env.HACHIMI_TEST_PERMISSION_TTL_MS)
  return {
    apns: apnsFromEnvironment(env, isolated),
    heartbeat: heartbeatFromEnvironment(env, workspace, isolated),
    resetHeartbeat: env.HACHIMI_HEARTBEAT_ENABLED === 'false',
    desktop: enabled(env.HACHIMI_DESKTOP_ENABLED ?? 'false') ? desktopTarget(env.HACHIMI_VNC_TARGET ?? '127.0.0.1:5901') : undefined,
    remindersEnabled: enabled(env.HACHIMI_REMINDERS_ENABLED),
    interactiveEnabled: enabled(env.HACHIMI_INTERACTIVE_ENABLED),
    path: env.HACHIMI_DATABASE ?? 'hachimi.sqlite',
    token: env.HACHIMI_AUTH_TOKEN ?? '',
    gateDir: env.HACHIMI_TEST_GATE_DIR,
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
