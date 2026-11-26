import { randomUUID } from 'node:crypto'
import type { PermissionDecision } from '@hachimi/protocol'
import { AgyAcpExecutor } from '../acp/agy-acp-executor.ts'
import type { LaunchOptions } from '../acp/process-launcher.ts'
import { waitForWorkerExit } from '../acp/worker-lifetime.ts'
import { openDatabase } from '../db/database.ts'
import { deletePushToken, registerPushToken } from '../db/outbox.ts'
import { claimGateway, getWorkerPaths, registerWorker, unregisterWorker } from '../db/runtime-state.ts'
import { createSession, getSession, getSnapshot, listMessages, listSessions } from '../db/sessions.ts'
import type { MessagePage } from '../db/sessions.ts'
import { sweepStaleEpoch } from '../db/turns.ts'
import { createAuth } from './auth.ts'
import { createGatewayEvents } from './gateway-events.ts'
import { createGatewayGates } from './gateway-gates.ts'
import { createPermissionCoordinator } from './permission-coordinator.ts'
import { createTurnOrchestrator } from './turn-orchestrator.ts'

type GatewayOptions = {
  path: string
  token: string
  launch: LaunchOptions
  gateDir?: string
  permissionLifetimeMs?: number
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
  const db = openDatabase(options.path)
  let releaseGateway: (() => void) | undefined
  const runEpoch = randomUUID()
  try {
    releaseGateway = claimGateway(db, process.pid, isProcessRunning)
    await Promise.all(getWorkerPaths(db).map(async (path) => {
      await waitForWorkerExit(path)
      unregisterWorker(db, path)
    }))
    sweepStaleEpoch(db, runEpoch, Date.now())
  } catch (error) {
    releaseGateway?.()
    db.close()
    throw error
  }

  const shutdown = new AbortController()
  const events = createGatewayEvents()
  const gate = createGatewayGates(options.gateDir)
  const executor = new AgyAcpExecutor(options.launch, (path) => registerWorker(db, path), (path) => unregisterWorker(db, path))
  const permissions = createPermissionCoordinator(db, runEpoch, events, gate, shutdown.signal, options.permissionLifetimeMs ?? 3600000)
  const turns = createTurnOrchestrator({ db, executor, events, gate, permissions, shutdown: shutdown.signal, runEpoch })

  return {
    auth,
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
        await executor.close()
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
  const lifetime = Number(env.HACHIMI_TEST_PERMISSION_TTL_MS)
  return {
    path: env.HACHIMI_DATABASE ?? 'hachimi.sqlite',
    token: env.HACHIMI_AUTH_TOKEN ?? '',
    gateDir: env.HACHIMI_TEST_GATE_DIR,
    permissionLifetimeMs: fakeAgy && Number.isSafeInteger(lifetime) && lifetime > 0 && lifetime <= 3600000 ? lifetime : undefined,
    launch: {
      executable: env.HACHIMI_AGY ?? 'agy',
      args: ['acp', '--mode', 'auto'],
      cwd: env.HACHIMI_WORKSPACE ?? process.cwd(),
      fakeAgy,
      stderrLogPath: env.HACHIMI_ACP_STDERR_LOG,
    },
  }
}
