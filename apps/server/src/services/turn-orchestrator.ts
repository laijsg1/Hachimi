import type { Message, Turn } from '@hachimi/protocol'
import type { AgentExecutor } from '../acp/agent-executor.ts'
import { executeUntilQuiescent } from '../acp/agent-executor.ts'
import { EventCollapser } from '../acp/event-collapser.ts'
import type { openDatabase } from '../db/database.ts'
import { findLocalMessage, getSession } from '../db/sessions.ts'
import { beginTurnWithUserMessage, completeTurnTransaction } from '../db/turns.ts'
import type { MemoryBudget } from './memory-budget.ts'
import type { DesktopLease } from './desktop-lease.ts'
import { AcpSemaphore } from './acp-semaphore.ts'
import type { GatewayEvents } from './gateway-events.ts'
import type { GatewayGate } from './gateway-gates.ts'
import type { PermissionCoordinator } from './permission-coordinator.ts'
import { SessionInbox } from './session-inbox.ts'
import { createTurnProgress } from './turn-progress.ts'
import { reportAttachments } from '../workspace/reports.ts'

type Context = {
  db: ReturnType<typeof openDatabase>
  executor: AgentExecutor
  desktop?: DesktopLease
  budget?: MemoryBudget
  events: GatewayEvents
  gate: GatewayGate
  permissions: PermissionCoordinator
  shutdown: AbortSignal
  runEpoch: string
  workspace: string
  wakeOutbox: () => void
}

type ActiveTurn = { turn: Turn; cancel: AbortController; committed: boolean }

export function createTurnOrchestrator(ctx: Context) {
  const { db, executor, events, gate, permissions, shutdown, runEpoch } = ctx
  const semaphore = new AcpSemaphore()
  const active = new Map<string, ActiveTurn>()
  const inboxes = new Map<string, SessionInbox>()
  const admissions = new Map<string, Promise<Message>>()

  function runAgent<Result>(signal: AbortSignal, run: () => Promise<Result>) {
    return semaphore.run(signal, async () => {
      const release = await ctx.budget?.acquireWorker(signal)
      try {
        return await (ctx.desktop ? ctx.desktop.runAgent(signal, run) : run())
      } finally {
        release?.()
      }
    })
  }

  function publishSession(sessionId: string) {
    const session = getSession(db, sessionId)
    if (session) events.persistent({ type: 'session.updated', session })
  }

  async function execute(state: ActiveTurn, text: string) {
    const { turn, cancel } = state
    const signal = AbortSignal.any([cancel.signal, shutdown])
    const collapser = new EventCollapser()
    const progress = createTurnProgress(turn, events)
    const chunks: string[] = []
    let status: 'completed' | 'cancelled' | 'failed'
    try {
      const outcome = await runAgent(signal, () => executeUntilQuiescent(executor, {
        usage: { role: 'worker', origin: 'legacy_turn', turnId: turn.id, productSessionId: turn.sessionId },
        sessionId: turn.sessionId, text, signal,
        onUpdate(update) {
          const event = collapser.consumeUpdate(update)
          if (event.type === 'text') chunks.push(event.text)
          else progress.observe(event.label)
        },
        onPermission(request, requestSignal) {
          return permissions.request(turn, request.toolCall.toolCallId, collapser.permission(request),
            AbortSignal.any([signal, requestSignal]), progress)
        },
      }))
      status = outcome === 'interrupted_unknown' ? 'failed' : outcome
    } catch {
      status = signal.aborted ? 'cancelled' : 'failed'
    } finally {
      progress.stop()
    }

    await gate('turn_before_commit', shutdown)
    shutdown.throwIfAborted()
    if (cancel.signal.aborted) status = 'cancelled'
    const replyText = chunks.join('')
    const attachments = status === 'completed' ? await reportAttachments(ctx.workspace, replyText).catch(() => []) : []
    shutdown.throwIfAborted()
    if (cancel.signal.aborted) status = 'cancelled'
    const reason = status === 'failed' ? '任务未能完成' : null
    const result = completeTurnTransaction(db, {
      turn, status, now: Date.now(), reason,
      ...(status === 'completed' && { reply: { text: replyText, attachments } }),
    })
    state.committed = true
    if (!result) return
    await gate('turn_before_broadcast', shutdown)
    shutdown.throwIfAborted()
    for (const permission of result.permissions) permissions.publish(permission)
    if (result.message) {
      events.persistent({ type: 'message.created', message: result.message })
      ctx.wakeOutbox()
    }
    events.persistent({ type: 'turn.updated', turn: result.turn })
    publishSession(turn.sessionId)
    if (reason) events.dot(turn.sessionId, { status: 'failed', turnId: turn.id, reason })
    else if (status !== 'failed') events.dot(turn.sessionId, { status, turnId: turn.id })
  }

  function enqueue<Result>(sessionId: string, lane: 'live' | 'deferred', task: () => Promise<Result>) {
    const inbox = inboxes.get(sessionId) ?? new SessionInbox()
    inboxes.set(sessionId, inbox)
    return inbox.enqueue(lane, task).finally(() => {
      void inbox.idle().then(() => {
        if (inbox.isIdle() && inboxes.get(sessionId) === inbox) inboxes.delete(sessionId)
      })
    })
  }

  return {
    async post(sessionId: string, localId: string, text: string) {
      shutdown.throwIfAborted()
      if (!getSession(db, sessionId)) return
      const existing = findLocalMessage(db, sessionId, localId)
      if (existing) return existing
      const key = JSON.stringify([sessionId, localId])
      const pending = admissions.get(key)
      if (pending) return pending
      const admission = Promise.withResolvers<Message>()
      admissions.set(key, admission.promise)

      void enqueue(sessionId, 'live', async () => {
        shutdown.throwIfAborted()
        const { message, turn } = beginTurnWithUserMessage(db, {
          sessionId, localId, text, runEpoch, now: Date.now(),
        })
        admission.resolve(message)
        admissions.delete(key)
        if (!turn) return
        const state = { turn, cancel: new AbortController(), committed: false }
        active.set(sessionId, state)
        try {
          events.persistent({ type: 'message.created', message })
          events.persistent({ type: 'turn.updated', turn })
          publishSession(sessionId)
          await execute(state, text)
        } finally {
          active.delete(sessionId)
        }
      }).catch((error: unknown) => {
        if (!shutdown.aborted) process.stderr.write('任务编排失败\n')
        admission.reject(error)
        admissions.delete(key)
      })

      return admission.promise
    },
    cancel(sessionId: string) {
      const state = active.get(sessionId)
      if (!state || state.committed || state.cancel.signal.aborted) return
      state.cancel.abort()
      return state.turn.id
    },
    async idle() {
      await Promise.all([...inboxes.values()].map((inbox) => inbox.idle()))
    },
  }
}
