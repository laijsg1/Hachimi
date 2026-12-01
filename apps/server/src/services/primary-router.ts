import { replyPreviewLimit } from '@hachimi/protocol'
import type { MessageV2, TurnV2 } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { readRootOpening, readTurnInput } from '../db/primary-tasks.ts'
import { commitRouterMutation, finishRouterDecision, insertRouterDecision, readRouterDecision, setRouterDispatch } from '../db/router-decisions.ts'
import type { GatewayEvents } from './gateway-events.ts'
import { stripOpening } from './receipt-text.ts'
import { createRouterChannel } from './router-channel.ts'
import { readRouterIntentInput } from '../db/router-intent-input.ts'
import { blocksRouterDispatch, verifyRouterIntent } from './router-intent-guard.ts'
import type { RouterIntentVerifier } from './router-intent-guard.ts'
import { untilRouterAbort } from './router-lifetime.ts'
import type { createSteerCoordinator } from './steer-coordinator.ts'
import type { CancellationResult } from './steer-coordinator.ts'

export function createPrimaryRouter(db: ReturnType<typeof openDatabase>, model: Parameters<typeof createRouterChannel>[1],
  hooks: Parameters<typeof createRouterChannel>[2] & {
    events: GatewayEvents
    timeline: (message: MessageV2) => void
    publish: (task: TurnV2) => void
    settled: (result: CancellationResult) => void
    steering: ReturnType<typeof createSteerCoordinator>
    verifier?: RouterIntentVerifier
    deadlineMs?: number
    waitForDrain?: boolean
    workerEnabled: boolean
  }) {
  const router = createRouterChannel(db, model, hooks)
  let consecutiveFailures = 0
  let openUntilMs = 0

  async function execute(task: TurnV2, signal: AbortSignal) {
    const input = readTurnInput(db, task.id)
    insertRouterDecision(db, task, false, Date.now())
    const source = readRouterIntentInput(db, task)
    setRouterDispatch(db, task, false, Date.now())
    const decision = source ? await verifyRouterIntent(source, signal, hooks.verifier, {
      role: 'micro', origin: 'router_intent', productSessionId: task.sessionId, turnId: task.id, turnGeneration: task.generation,
    }) : 'blocked'
    const timeout = AbortSignal.timeout(hooks.deadlineMs ?? 45_000)
    const lifetime = AbortSignal.any([signal, timeout])
    if (!lifetime.aborted) setRouterDispatch(db, task, !blocksRouterDispatch(decision), Date.now())
    const canFallback = hooks.workerEnabled || (input.desktop && input.allowDesktop)
    if (!signal.aborted && !blocksRouterDispatch(decision) && canFallback && Date.now() < openUntilMs) {
      const result = finishRouterDecision(db, task, Date.now(), {
        status: 'failed', fallback: true, timedOut: false, text: '',
      })
      if (result?.dispatch?.receipt) hooks.timeline(result.dispatch.receipt)
      if (result?.dispatch?.worker) hooks.publish(result.dispatch.worker)
      if (result?.settlement) hooks.settled({ ...result.settlement, successor: undefined })
      return
    }
    let text = ''
    let postDispatchLocked = false
    let previewTimer: ReturnType<typeof setTimeout> | undefined
    let lastPreview: string | undefined
    let quiescent = false

    function preview() {
      previewTimer = undefined
      if (lifetime.aborted || postDispatchLocked) return
      const visible = stripOpening(text, readRootOpening(db, task)).slice(0, replyPreviewLimit)
      if (visible === lastPreview) return
      lastPreview = visible
      hooks.events.replyPreview(task, visible)
    }

    const run = router.execute(task, input, lifetime, decision, {
      opening: () => text,
      onMutation(result) {
        if (result.thread) {
          postDispatchLocked = true
          clearTimeout(previewTimer)
          hooks.threads?.created(result.thread)
        }
        if (result.worker) {
          postDispatchLocked = true
          clearTimeout(previewTimer)
          if (result.receipt) hooks.timeline(result.receipt)
          hooks.publish(result.worker)
        }
        if (result.cancellation) {
          text = ''
          hooks.steering.apply(result.cancellation)
        }
      },
      text(delta) {
        if (postDispatchLocked || !delta || text.length >= 65536) return
        text = (text + delta).slice(0, 65536)
        if (lastPreview === undefined) preview()
        else previewTimer ??= setTimeout(preview, 80).unref()
      },
    }).catch(() => 'failed' as const).then((status) => {
      quiescent = status !== 'interrupted_unknown'
      return status
    })

    try {
      let status = await untilRouterAbort(run, lifetime)
      if (!status && hooks.waitForDrain) status = await run
      else if (!status && !signal.aborted) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        if (quiescent) status = await run
      }
      if (signal.aborted) {
        hooks.steering.finish(task, true)
        return
      }
      const timedOut = timeout.aborted
      if ((timedOut || status !== 'completed') && typeof decision === 'object' && readRouterDecision(db, task.id)?.phase === 'pending') {
        const committed = commitRouterMutation(db, task, {
          action: decision.intent === 'stop' ? 'stop_worker' : 'steer_worker',
          callId: 'verified-control-fallback',
          turnId: decision.turnId,
          generation: decision.generation,
          ...(decision.instruction !== undefined && { instruction: decision.instruction }),
        }, Date.now())
        if (committed?.cancellation) {
          text = ''
          hooks.steering.apply(committed.cancellation)
        }
      }
      if (!blocksRouterDispatch(decision) && !signal.aborted) {
        if (timedOut || status === 'failed') {
          if (++consecutiveFailures >= 2) openUntilMs = Date.now() + 60_000
        } else if (status === 'completed') {
          consecutiveFailures = 0
          openUntilMs = 0
        }
      }
      const fallback = (hooks.workerEnabled || (input.desktop && input.allowDesktop)) && quiescent && (timedOut || status === 'failed' || status === 'cancelled')
      const result = finishRouterDecision(db, task, Date.now(), {
        status: timedOut ? 'failed' : status ?? 'failed', fallback, timedOut,
        text: timedOut || status !== 'completed' ? '' : stripOpening(text, readRootOpening(db, task)),
      })
      if (!result) return
      if (result.dispatch?.receipt) hooks.timeline(result.dispatch.receipt)
      if (result.dispatch?.worker) hooks.publish(result.dispatch.worker)
      if (result.settlement) hooks.settled({ ...result.settlement, successor: undefined })
    } finally {
      clearTimeout(previewTimer)
    }
  }

  return { get enabled() { return router.enabled }, execute }
}
