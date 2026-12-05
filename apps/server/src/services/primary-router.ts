import type { RouterCancellationProof } from '../db/router-sessions.ts'
import { readRouterBinding, deferRouterDeliveryRelease, routerDeliveryDrained, settleRouterDelivery } from '../db/router-sessions.ts'
import { replyPreviewLimit } from '@hachimi/protocol'
import type { MessageV2, TurnV2 } from '@hachimi/protocol'
import { transaction } from '../db/database.ts'
import type { openDatabase } from '../db/database.ts'
import { findRouterBatch, splitUnstartedRouterBatch } from '../db/router-batches.ts'
import { readRootOpening, readTurnInput } from '../db/primary-tasks.ts'
import { finishRouterDecision, finishRouterFault, insertRouterDecision } from '../db/router-decisions.ts'
import { readRouterCheck } from '../db/router-checks.ts'
import { hasControlContext, readRouterIntentInput } from '../db/router-intent-input.ts'
import { PromptTooLarge } from './primary-context.ts'
import type { GatewayEvents } from './gateway-events.ts'
import { stripOpening } from './receipt-text.ts'
import { createRouterChannel } from './router-channel.ts'
import type { RouterIntentVerifier } from './router-intent-guard.ts'
import { routerDrainMs, untilRouterAbort } from './router-lifetime.ts'
import { runRouterVerification } from './router-verification.ts'
import type { createSteerCoordinator, CancellationResult } from './steer-coordinator.ts'

export const defaultPrimaryRouterDeadlineMs = 50_000

export function createPrimaryRouter(db: ReturnType<typeof openDatabase>, model: Parameters<typeof createRouterChannel>[1],
  hooks: Parameters<typeof createRouterChannel>[2] & {
    events: GatewayEvents
    timeline: (message: MessageV2) => void
    publish: (task: TurnV2) => void
    settled: (result: CancellationResult) => void
    steering: ReturnType<typeof createSteerCoordinator>
    verifier?: RouterIntentVerifier
    discardResident?: (homeScope: string) => Promise<void>
    preparationMs?: number
    deadlineMs?: number
    workerEnabled: boolean
    desktopEnabled?: boolean
  }) {
  const router = createRouterChannel(db, model, hooks)
  let consecutiveFailures = 0
  let openUntilMs = 0
  let unreleased: Promise<unknown> | undefined

  function publish(result: ReturnType<typeof finishRouterDecision>) {
    if (result?.dispatch?.receipt) hooks.timeline(result.dispatch.receipt)
    if (result?.dispatch?.worker) hooks.publish(result.dispatch.worker)
    if (result?.settlement) hooks.settled({ ...result.settlement, successor: undefined })
  }

  async function execute(task: TurnV2, signal: AbortSignal) {
    if (signal.aborted) { hooks.steering.finish(task, true); return }
    const input = readTurnInput(db, task.id)
    insertRouterDecision(db, task, true, Date.now())
    const visible = readRouterIntentInput(db, task)
    const observed = readRouterIntentInput(db, task, true)
    const batch = findRouterBatch(db, task.sessionId, task.userMessageId)
    const multiMember = (batch?.count ?? 0) > 1
    const buffered = multiMember || Boolean(observed && hasControlContext(observed))
    const duration = hooks.deadlineMs ?? defaultPrimaryRouterDeadlineMs
    const clock = new AbortController()
    const timeout = clock.signal
    const expire = () => clock.abort('watchdog')
    let phaseTimer = setTimeout(expire, hooks.preparationMs ?? duration).unref()
    let executionDeadline: number | undefined
    let releaseHold: (() => void) | undefined
    let deferred = false
    let cancelled: RouterCancellationProof | undefined
    const cancelCoord = new AbortController()
    const lifetime = AbortSignal.any([signal, timeout, cancelCoord.signal])
    const canFallback = hooks.workerEnabled || Boolean(input.allowDesktop && hooks.desktopEnabled)
    let text = ''
    let locked = false
    let previewTimer: ReturnType<typeof setTimeout> | undefined
    let proposalTimer: ReturnType<typeof setTimeout> | undefined
    let lastPreview: string | undefined

    async function finishHold() {
      try {
        if (cancelled) {
          const kept = readRouterBinding(db, task.sessionId)
          if (!kept?.cancelledNotice || kept.homeScope !== cancelled.lease.homeScope || kept.version !== cancelled.lease.fence + 1) {
            await cancelled.discard()
          }
        }
      } finally { releaseHold?.() }
    }

    function preview() {
      previewTimer = undefined
      if (lifetime.aborted || locked) return
      const value = stripOpening(text, readRootOpening(db, task)).slice(0, replyPreviewLimit)
      if (!value || value === lastPreview) return
      lastPreview = value
      hooks.events.replyPreview(task, value)
    }

    try {
      const skip = !router.enabled || input.desktop || Date.now() < openUntilMs || Boolean(unreleased)
      let status: Awaited<ReturnType<typeof router.execute>> | undefined = 'failed'
      let released = !unreleased
      if (!skip) {
        const run = router.execute(task, input, lifetime, visible, {
          startExecution() {
            if (executionDeadline === undefined) {
              clearTimeout(phaseTimer)
              phaseTimer = setTimeout(expire, duration).unref()
              executionDeadline = Date.now() + duration
            }
            return executionDeadline
          },
          onCancellation(proof) { cancelled = proof },
          takeHold(release) { releaseHold = release },
          disconnected: () => cancelCoord.abort('transport_disconnected'),
          opening: () => text,
          onProposal(graceMs) {
            locked = true
            text = ''
            clearTimeout(previewTimer)
            if (graceMs === 0) cancelCoord.abort('proposal_abort')
            else proposalTimer = setTimeout(() => cancelCoord.abort('proposal_abort'), graceMs).unref()
          },
          onMutation(result) {
            locked = true
            clearTimeout(previewTimer)
            if (result.thread) hooks.threads?.created(result.thread)
            if (result.receipt) hooks.timeline(result.receipt)
            if (result.worker) hooks.publish(result.worker)
          },
          text(delta) {
            if (locked || !delta || text.length >= 65536) return
            text = (text + delta).slice(0, 65536)
            if (buffered) return
            if (lastPreview === undefined) preview()
            else previewTimer ??= setTimeout(preview, 80).unref()
          },
        }).catch((error: unknown) => error instanceof PromptTooLarge ? 'prompt-too-large' as const : 'failed' as const)
        const outcome = await untilRouterAbort(run, lifetime) ?? await untilRouterAbort(run, AbortSignal.timeout(routerDrainMs))
        if (outcome === 'prompt-too-large') {
          if (!signal.aborted && multiMember) {
            const requeued = splitUnstartedRouterBatch(db, task, Date.now())
            if (requeued.length) { requeued.forEach(hooks.publish); return }
          }
          status = 'failed'
        } else status = outcome
        released = Boolean(status && status !== 'interrupted_unknown')
        if (!status) {
          deferred = true
          unreleased = run
          deferRouterDeliveryRelease(db, task)
          const release = async () => {
            if (unreleased === run) unreleased = undefined
            try { transaction(db, () => settleRouterDelivery(db, task, 'unknown', true)) }
            finally { await finishHold() }
          }
          void run.then(release, release).catch(() => { process.stderr.write('Router 投递释放失败\n') })
        }
      }
      if (signal.aborted) {
        const completed = status === 'completed' ? readRouterBinding(db, task.sessionId) : undefined
        hooks.steering.finish(task, released || routerDeliveryDrained(db, task), released ? cancelled : undefined)
        if (completed && readRouterBinding(db, task.sessionId)?.homeScope !== completed.homeScope) {
          await hooks.discardResident?.(completed.homeScope)
        }
        return
      }
      const proposal = readRouterCheck(db, task)
      if (!released && proposal?.cause === 'proposal' && routerDeliveryDrained(db, task)) released = true
      const timedOut = timeout.aborted
      const failed = timedOut || status !== 'completed'
      if (!skip && !proposal && status !== 'router_vps_purging') {
        if (failed) {
          if (++consecutiveFailures >= 2) openUntilMs = Date.now() + 60_000
        } else {
          consecutiveFailures = 0
          openUntilMs = 0
        }
      }
      if (!failed && !proposal) {
        if (buffered && !multiMember) preview()
        publish(finishRouterDecision(db, task, Date.now(), {
          status: 'completed', fallback: false, timedOut: false, text: stripOpening(text, readRootOpening(db, task)),
        }))
        return
      }
      const fault = finishRouterFault(db, task, Date.now(), {
        status: timedOut || status === 'router_vps_purging' ? 'failed' : status ?? 'failed', fallback: canFallback, timedOut, unavailable: status === 'router_vps_purging', text: '',
      }, observed, released)
      if (fault.verify) {
        const verified = await runRouterVerification(db, task, signal, released, canFallback, hooks.verifier)
        if (signal.aborted) hooks.steering.finish(task, true)
        if (verified?.cancellation) hooks.steering.apply(verified.cancellation)
        publish(verified?.result)
      } else publish(fault.result)
    } finally {
      clearTimeout(previewTimer)
      clearTimeout(proposalTimer)
      clearTimeout(phaseTimer)
      if (!deferred) await finishHold()
    }
  }

  return { get enabled() { return router.enabled }, execute }
}
