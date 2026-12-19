import { randomUUID } from 'node:crypto'
import { realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { formatWorkbenchSystemPrompt } from '../acp/local-profile.ts'
import { workerActivationSchema } from '../acp/worker-cache-scope.ts'
import type { WorkerContinuation } from '../acp/agent-executor.ts'
import { transaction } from '../db/database.ts'
import { hasExternalForget } from '../db/memory-privacy.ts'
import { findTask, hasQueuedUserWorker, readTurnInput } from '../db/primary-tasks.ts'
import { readBindingLocale, readUserLocale } from '../db/workbench-state.ts'
import {
  exposedWorkerMemoryRevision, autoCompactCandidates, claimAutoCompactBinding, commitAutoCompactBinding, releaseAutoCompactBinding, verifyAutoCompactFence,
} from '../db/session-bindings.ts'
import type { AutoCompactFence } from '../db/session-bindings.ts'
import { insertTimelineMessage } from '../db/sessions.ts'
import { findTaskThread, setTaskThreadMaintenanceStatusLabel } from '../db/task-threads.ts'
import { readCustomContext } from '../proactive/context-assembler.ts'
import { formatMcpCapabilitySignature, mcpAuthorizationTightened } from './broker-tools.ts'
import type { GatewaySessionCache } from './gateway-session-cache.ts'
import type { MemoryBudget } from './memory-budget.ts'
import { defaultWorkerCompactInstructions, formatCompactTokens } from './primary-worker.ts'
import type { WorkerContext } from './primary-worker.ts'
import { directoryIdentity, workerEnvironmentDigest } from './worker-continuation.ts'
import { desktopManifest, workerMcpSignature } from './worker-tools.ts'

type Context = WorkerContext & { cache: GatewaySessionCache; budget: MemoryBudget; shutdown: AbortSignal; wake(): void; nudgeMemory?: (session: string) => void; sessionId: string }

async function compact(ctx: Context, fence: AutoCompactFence, signal: AbortSignal) {
  const { db, cache } = ctx
  const { previous, sessionId, chainId, epoch } = fence
  const project = previous.tool_profile === 'project' ? ctx.projectExecution : undefined
  const executor = project ? ctx.projectExecutor : ctx.executor
  const backend = executor?.sessionCacheBackend
  if (!executor || !backend || backend !== previous.storage_backend || (previous.tool_profile === 'project' && !project)) return
  const session = previous.agy_session_id
  const model = previous.negotiated_model
  const thought = previous.thought_level ?? ''
  if (!session || !model || !previous.last_run_epoch) return
  const last = db.prepare(`SELECT d.turn_id FROM session_deliveries d JOIN turn_inputs i ON i.turn_id = d.turn_id
    WHERE d.home_scope = ? AND d.state = 'committed' AND coalesce(i.operation_kind, 'message') = 'message'
    ORDER BY d.rowid DESC LIMIT 1`).get(previous.home_scope)
  const task = last && findTask(db, String(last.turn_id))
  if (!task) return
  const input = readTurnInput(db, task.id)
  const exposedRevision = exposedWorkerMemoryRevision(db, previous.home_scope)
  const externalForget = () => hasExternalForget(db, previous.committed_privacy_revision ?? 0, previous.home_scope, exposedRevision)
  const compactLocale = readBindingLocale(db, 'worker:' + chainId, previous.home_scope)?.initial ?? readUserLocale(db)
  const systemPromptAppend = cache.systemPromptAppend
    ? formatWorkbenchSystemPrompt(cache.systemPromptAppend, compactLocale)
    : undefined
  const reportScope = randomUUID()
  const cwd = previous.cwd
  const lifetime = new AbortController()
  const cacheUser = await cache.begin(signal)
  const active = AbortSignal.any([signal, cacheUser.signal, lifetime.signal])
  const unwatch = cache.watchResume(previous.home_scope, () => lifetime.abort('policy_invalidation'))
  async function valid() {
    active.throwIfAborted()
    const identity = await cache.identity(backend!)
    if (!identity.reusable || identity.account !== previous.account_id || identity.credential !== previous.credential_fingerprint) return false
    const thread = findTaskThread(db, sessionId)
    if (!thread || (project ? project.directory(thread.cwd ?? project.defaultCwd).cwd !== cwd : cwd !== join(await realpath(ctx.workspace), '.hachimi-worker', chainId))) return false
    if (project && workerEnvironmentDigest([directoryIdentity(cwd), project.repository(cwd), project.roots.map(directoryIdentity)]) !== previous.project_identity) return false
    const trusted = await readCustomContext(ctx.workspace, 'agents')
    const digest = workerEnvironmentDigest([cache.policyFingerprint(), trusted, directoryIdentity(cwd), cache.systemPromptAppend,
      input.desktop, input.allowDesktop, input.allowWorkbenchTools])
    if (digest !== previous.environment_digest) return false
    let signature = formatMcpCapabilitySignature({ v: 2, connectors: {}, serverNames: {} })
    if (ctx.broker) {
      const connectors = ctx.workerBrokerAccess?.(task!) ?? ctx.broker.connectorAccess()
      const workbench = ctx.broker.workbenchDefinitions(task!)
      const desktop = ctx.desktopAutomationEnabled && ctx.desktop && ctx.desktopBridge
        ? await desktopManifest(ctx.desktopBridge, ctx.desktop, active, false) : undefined
      signature = workerMcpSignature(ctx.broker, { connectors, workbench, desktop,
        recall: Boolean((project || ctx.scopedReports || desktop || workbench.length || connectors.length) && ctx.broker.recallEnabled(task!)),
        memory: ctx.broker.memoryEnabled(task!), handback: ctx.broker.handbackEnabled(task!) })
    }
    return !active.aborted && !mcpAuthorizationTightened(previous.mcp_signature, signature)
      && !externalForget() && verifyAutoCompactFence(db, fence)
  }
  let quiescence: Promise<unknown> | undefined
  try {
    if (!await valid()) return
    let confirmed = false
    let tokens: number | undefined
    const continuation: WorkerContinuation = {
      activation: workerActivationSchema.parse({ format: 1, role: 'worker', mode: previous.tool_profile,
        homeScope: previous.home_scope, chainId, fence: fence.version, epoch, expectedEpoch: previous.last_run_epoch,
        account: previous.account_id, credential: previous.credential_fingerprint, cwd, reportScope, sessionId: session,
        preserveSnapshot: true, maintenance: true, mcpServers: [], systemPromptAppend }),
      expected: { model, thought, providerVersion: previous.provider_version, async route({ selectModel, confirmArm }) {
        if (!await selectModel(model) || !await confirmArm({ modelId: model, thoughtLevel: thought })) throw new Error('worker_compact_model_changed')
      } },
      verifyIdentity: valid,
      async blocks(kind) {
        if (kind !== 'delta' || !await valid()) throw new Error('worker_compact_fence_lost')
        return [{ type: 'text', text: '/compact ' + defaultWorkerCompactInstructions }]
      },
      onPrepared() { active.throwIfAborted() },
      beforePrompt() {
        if (active.aborted || !verifyAutoCompactFence(db, fence) || externalForget()) throw new Error('worker_compact_fence_lost')
      },
      onQuiescent(result) {
        confirmed = result.cached && result.drained && result.sent && result.setup?.path === 'resume' && result.setup.sessionId === session
        const call = result.usage?.calls.findLast(call => call.inputTotal !== null && call.output !== null)
        tokens = result.contextTokens ?? (call ? call.inputTotal! + call.output! : undefined)
      },
    }
    const status = await executor.execute({ usage: { role: 'worker', origin: 'primary_worker', productSessionId: sessionId },
      sessionId, text: '/compact', mcpServers: [], isolated: true, freshProcess: true, signal: active, cwd, continuation,
      ...(project ? { project: { cwd, reportScope } } : { scopedReport: { cwd, reportScope } }),
      onUpdate() {}, onPermission: async () => ({ outcome: 'cancelled' }), onIsolated(pending) { quiescence = pending },
    })
    if (status !== 'completed' || !confirmed || !await valid()) return
    const message = transaction(db, () => {
      if (active.aborted || externalForget() || !commitAutoCompactBinding(db, fence, tokens)) return
      return insertTimelineMessage(db, { id: randomUUID(), sessionId, turnId: null, localId: null, role: 'system',
        kind: 'system_notice', text: '已自动压缩上下文' + (tokens === undefined ? '' : '（当前约 ' + formatCompactTokens(tokens) + '）'),
        attachments: [], createdAtMs: Date.now() })
    })
    if (message) ctx.events.persistent({ type: 'message.created', message })
  } finally {
    try {
      await quiescence?.catch(() => undefined)
      await rm(join(ctx.workspace, 'reports', reportScope), { recursive: true, force: true })
      if (backend === 'local') {
        const binding = db.prepare("SELECT last_run_epoch FROM session_bindings WHERE home_scope=? AND status='ready'").get(previous.home_scope)
        if (typeof binding?.last_run_epoch === 'string') await cache.local.reconcileSnapshot(previous.home_scope, binding.last_run_epoch)
      }
    } finally { unwatch(); cacheUser.release() }
  }
}

export function computeAutoCompactScanIntervalMs(autoCompactIdleMs: number): number {
  return Math.min(60_000, Math.max(100, Math.floor(autoCompactIdleMs / 3)))
}

export function createThreadAutoCompact(ctx: Context) {
  const { cache, db } = ctx
  const limits = cache.maintenanceLimits
  const flights = new Map<string, { controller: AbortController; done: Promise<void> }>()
  function scan() {
    if (ctx.shutdown.aborted) return
    for (const id of autoCompactCandidates(db, Date.now(), limits)) {
      if (flights.has(id)) continue
      const release = ctx.budget.reserveBackgroundWorker(hasQueuedUserWorker(db, ctx.sessionId))
      if (!release) break
      const controller = new AbortController()
      const signal = AbortSignal.any([controller.signal, ctx.shutdown, AbortSignal.timeout(limits.autoCompactTimeoutMs)])
      const done = Promise.resolve().then(async () => {
        signal.throwIfAborted()
        const fence = claimAutoCompactBinding(db, id, Date.now(), limits)
        if (!fence) return
        try {
          if (setTaskThreadMaintenanceStatusLabel(db, id, '正在自动压缩上下文…')) ctx.threadHooks?.publish(id)
          ctx.nudgeMemory?.(id)
          await compact(ctx, fence, signal)
        } finally {
          releaseAutoCompactBinding(db, fence, !controller.signal.aborted && !ctx.shutdown.aborted, Date.now())
          if (setTaskThreadMaintenanceStatusLabel(db, id, null)) ctx.threadHooks?.publish(id)
        }
      }).catch(() => { if (!signal.aborted) process.stderr.write('子会话自动压缩未完成\n') }).finally(() => {
        flights.delete(id)
        release()
        ctx.wake()
      })
      flights.set(id, { controller, done })
    }
  }
  const timer = limits.autoCompactIdleMs
    ? setInterval(scan, computeAutoCompactScanIntervalMs(limits.autoCompactIdleMs)).unref()
    : undefined
  async function preemptAll() {
    const active = [...flights.values()]
    active.forEach(flight => flight.controller.abort())
    await Promise.all(active.map(flight => flight.done))
  }
  return {
    scan, activeSessionIds: () => [...flights.keys()], preemptAll,
    preemptSession(sessionId: string) {
      const flight = flights.get(sessionId)
      if (!flight) return false
      flight.controller.abort()
      return true
    },
    preemptOne() { flights.values().next().value?.controller.abort() },
    async close() { clearInterval(timer); await preemptAll() },
  }
}
