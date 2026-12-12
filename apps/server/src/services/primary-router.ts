import { deliveryExternallyForgotten } from '../db/memory-privacy.ts'
import type { RouterCancellationProof, RouterOwner } from '../db/router-sessions.ts'
import { readRouterBinding, deferRouterDeliveryRelease, routerDeliveryDrained, settleRouterDelivery } from '../db/router-sessions.ts'
import { replyPreviewLimit } from '@hachimi/protocol'
import type { MessageCard, MessageV2, TurnV2 } from '@hachimi/protocol'
import { maxSettledOrder } from '../db/context-archive.ts'
import { transaction } from '../db/database.ts'
import type { openDatabase } from '../db/database.ts'
import { memoryRevision } from '../db/memory-items.ts'
import { findRouterBatch, splitUnstartedRouterBatch } from '../db/router-batches.ts'
import { readRootOpening, readTurnInput } from '../db/primary-tasks.ts'
import { finishRouterDecision, finishRouterFault, insertRouterDecision, readRouterDecision } from '../db/router-decisions.ts'
import { hasControlContext, readRouterIntentInput } from '../db/router-intent-input.ts'
import { routerThreadWatermarks } from '../db/router-readback.ts'
import { collectAllowedAttachmentIds, resolveAllowedAttachments } from './attachment-resolution.ts'
import { maxCardsPerTurn } from './card-normalization.ts'
import { PromptTooLarge } from './primary-context.ts'
import type { GatewayEvents } from './gateway-events.ts'
import { stripOpening } from './receipt-text.ts'
import { createRouterChannel } from './router-channel.ts'
import type { RouterIntentVerifier } from './router-intent-guard.ts'
import { routerDrainMs, untilRouterAbort } from './router-lifetime.ts'
import type { RouterEventScope } from './router-tools.ts'
import { runRouterVerification } from './router-verification.ts'
import type { createSteerCoordinator, CancellationResult } from './steer-coordinator.ts'

export const defaultRouterPreparationMs = 35_000
export const defaultPrimaryRouterDeadlineMs = 75_000
export const subsessionEventDeadlineMs = 45_000
export const routerCircuitFailureThreshold = 3
export const routerCircuitOpenWindowMs = 20_000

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
  let halfOpenProbeInFlight = false
  let unreleased: Promise<unknown> | undefined
  const catchups = new Map<string, string[]>()

  function recordCatchup(sessionId: string, note: string) {
    const list = catchups.get(sessionId) ?? []
    list.push(note)
    if (list.length > 8) list.splice(0, list.length - 8)
    catchups.set(sessionId, list)
  }

  function readCatchup(sessionId: string): readonly string[] {
    return [...(catchups.get(sessionId) ?? [])]
  }

  function consumeCatchup(sessionId: string, consumed?: readonly string[]) {
    if (!consumed) {
      catchups.delete(sessionId)
      return
    }
    const list = catchups.get(sessionId)
    if (!list?.length) return
    const remaining = list.slice(consumed.length)
    if (remaining.length) catchups.set(sessionId, remaining)
    else catchups.delete(sessionId)
  }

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
    const preparationDuration = hooks.preparationMs ?? Math.min(duration, defaultRouterPreparationMs)
    const clock = new AbortController()
    const timeout = clock.signal
    const expire = () => clock.abort('watchdog')
    let phaseTimer = setTimeout(expire, preparationDuration).unref()
    let executionDeadline: number | undefined
    let releaseHold: (() => void) | undefined
    let deferred = false
    let cancelled: RouterCancellationProof | undefined
    const cancelCoord = new AbortController()
    const lifetime = AbortSignal.any([signal, timeout, cancelCoord.signal])
    const canFallback = hooks.workerEnabled || Boolean(input.allowDesktop && hooks.desktopEnabled)
    let text = ''
    let collectedCards: MessageCard[] = []
    let locked = false
    let suppressPreview = false
    let previewTimer: ReturnType<typeof setTimeout> | undefined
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
      if (lifetime.aborted || locked || suppressPreview || deliveryExternallyForgotten(db, task)) return
      const value = stripOpening(text, readRootOpening(db, task)).slice(0, replyPreviewLimit)
      if (!value || value === lastPreview) return
      lastPreview = value
      hooks.events.replyPreview(task, value)
    }

    let claimedHalfOpenProbe = false
    try {
      const nowMs = Date.now()
      const circuitOpen = openUntilMs > 0 && nowMs < openUntilMs
      const halfOpenEligible = openUntilMs > 0 && nowMs >= openUntilMs
      const circuitBlocked = circuitOpen || (halfOpenEligible && halfOpenProbeInFlight)
      const skip = !router.enabled || input.desktop || circuitBlocked || Boolean(unreleased)
      if (!skip && halfOpenEligible) {
        halfOpenProbeInFlight = true
        claimedHalfOpenProbe = true
      }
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
          resetCards() { collectedCards = [] },
          onCard(card) {
            if (collectedCards.length >= maxCardsPerTurn) return false
            collectedCards.push(card)
            return true
          },
          onMutation(result) {
            if (result.cancellation) {
              clearTimeout(previewTimer)
              text = ''
              lastPreview = undefined
              suppressPreview = true
              hooks.steering.apply(result.cancellation)
              return
            }
            if (!result.replyThread) {
              clearTimeout(previewTimer)
              locked = true
            }
            if (result.thread) hooks.threads?.created(result.thread)
            if (result.receipt) hooks.timeline(result.receipt)
            if (result.worker) hooks.publish(result.worker)
            if (result.replyThread) {
              if (hooks.threads?.admitted) {
                hooks.threads.admitted(result.replyThread)
              } else {
                hooks.timeline(result.replyThread.message)
                if (result.replyThread.cancellation) hooks.steering.apply(result.replyThread.cancellation)
                else hooks.publish(result.replyThread.turn)
                hooks.threads?.publish(result.replyThread.sessionId)
              }
              if (result.replyThread.resolvedCheckins) {
                hooks.events.persistent({ type: 'task_thread.checkin_resolved', ...result.replyThread.resolvedCheckins })
              }
              if (result.replyThread.staleCards?.length) {
                for (const update of result.replyThread.staleCards) {
                  hooks.events.persistent({ type: 'message.cards_updated', ...update })
                }
              }
            }
          },
          text(delta) {
            if (locked || !delta || text.length >= 65536) return
            text = (text + delta).slice(0, 65536)
            if (buffered || suppressPreview) return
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
      const timedOut = timeout.aborted
      const failed = timedOut || status !== 'completed'
      if (!skip && status !== 'router_vps_purging' && status !== 'cancelled') {
        if (failed) {
          consecutiveFailures = claimedHalfOpenProbe
            ? Math.max(consecutiveFailures + 1, routerCircuitFailureThreshold)
            : consecutiveFailures + 1
          if (claimedHalfOpenProbe || consecutiveFailures >= routerCircuitFailureThreshold) {
            openUntilMs = Date.now() + routerCircuitOpenWindowMs
          }
        } else {
          consecutiveFailures = 0
          openUntilMs = 0
        }
      }
      if (!failed) {
        if (buffered && !multiMember && !suppressPreview) preview()
        const rawText = stripOpening(text, readRootOpening(db, task))
        const allowedThreadIds = new Set(routerThreadWatermarks(db, task.sessionId, task.inputWatermarkSeq).keys())
        const allowedIds = collectAllowedAttachmentIds(db, {
          sessionId: task.sessionId,
          watermarkSeq: task.inputWatermarkSeq,
          allowedThreadIds,
        })
        const resolved = resolveAllowedAttachments(db, rawText, allowedIds)
        const silentEmptyPending = readRouterDecision(db, task.id)?.phase === 'pending'
          && !resolved.text.trim()
          && collectedCards.length === 0
        if (!silentEmptyPending) {
          publish(finishRouterDecision(db, task, Date.now(), {
            status: 'completed',
            fallback: false,
            timedOut: false,
            text: resolved.text,
            attachments: resolved.attachments,
            ...(collectedCards.length > 0 && { cards: collectedCards }),
          }))
          return
        }
      }
      const faultStatus = timedOut || status === 'router_vps_purging' || status === 'completed' ? 'failed' : status ?? 'failed'
      const fault = finishRouterFault(db, task, Date.now(), {
        status: faultStatus, fallback: canFallback, timedOut, unavailable: status === 'router_vps_purging', text: '',
      }, observed, released)
      if (fault.verify) {
        const verified = await runRouterVerification(db, task, signal, released, canFallback, hooks.verifier)
        if (signal.aborted) hooks.steering.finish(task, true)
        if (verified?.cancellation) hooks.steering.apply(verified.cancellation)
        publish(verified?.result)
      } else publish(fault.result)
    } finally {
      if (claimedHalfOpenProbe) halfOpenProbeInFlight = false
      clearTimeout(previewTimer)
      clearTimeout(phaseTimer)
      if (!deferred) await finishHold()
    }
  }

  async function executeSubsessionEvent(input: {
    owner: Extract<RouterOwner, { kind: 'event' }>
    envelopeText: string
    eventScope: RouterEventScope
    signal: AbortSignal
  }): Promise<{ status: 'completed' | 'cancelled' | 'failed' | 'interrupted_unknown' | 'router_vps_purging'; text: string; retryable?: boolean }> {
    const { owner, envelopeText, eventScope, signal } = input
    if (signal.aborted) return { status: 'cancelled', text: '', retryable: false }
    const circuitOpen = openUntilMs > 0 && Date.now() < openUntilMs
    if (!router.enabled || unreleased || circuitOpen) return { status: 'failed', text: '', retryable: false }
    const duration = subsessionEventDeadlineMs
    const preparationDuration = hooks.preparationMs ?? Math.min(duration, defaultRouterPreparationMs)
    const clock = new AbortController()
    const timeout = clock.signal
    const expire = () => clock.abort('watchdog')
    let phaseTimer = setTimeout(expire, preparationDuration).unref()
    let executionDeadline: number | undefined
    let releaseHold: (() => void) | undefined
    let deferred = false
    const cancelCoord = new AbortController()
    const lifetime = AbortSignal.any([signal, timeout, cancelCoord.signal])
    let text = ''
    try {
      const watermarkRow = db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session_id = ?').get(owner.routerId)
      const watermarkSeq = Number(watermarkRow?.seq ?? 0)
      const memRev = memoryRevision(db)
      const settledOrder = maxSettledOrder(db)
      const run = router.executeEvent({
        owner,
        watermarkSeq,
        memoryRevision: memRev,
        maxSettledOrder: settledOrder,
        envelopeText,
        eventScope,
        outer: lifetime,
        startExecution() {
          if (executionDeadline === undefined) {
            clearTimeout(phaseTimer)
            phaseTimer = setTimeout(expire, duration).unref()
            executionDeadline = Date.now() + duration
          }
          return executionDeadline
        },
        takeHold(release) { releaseHold = release },
        disconnected: () => cancelCoord.abort('transport_disconnected'),
        text(delta) {
          if (!delta || text.length >= 65536) return
          text = (text + delta).slice(0, 65536)
        },
      }).catch(() => 'failed' as const)
      const outcome = await untilRouterAbort(run, lifetime) ?? await untilRouterAbort(run, AbortSignal.timeout(routerDrainMs))
      if (!outcome) {
        deferred = true
        unreleased = run
        deferRouterDeliveryRelease(db, owner)
        const release = async () => {
          if (unreleased === run) unreleased = undefined
          try { transaction(db, () => settleRouterDelivery(db, owner, 'unknown', true)) }
          finally { releaseHold?.() }
        }
        void run.then(release, release).catch(() => { process.stderr.write('Router 投递释放失败\n') })
        return { status: 'interrupted_unknown', text: '', retryable: false }
      }
      transaction(db, () => {
        settleRouterDelivery(db, owner, outcome === 'completed' ? 'completed' : outcome === 'interrupted_unknown' ? 'unknown' : 'invalid')
      })
      if (timeout.aborted) return { status: 'failed', text: '', retryable: false }
      const retryable = !signal.aborted && (outcome === 'failed' || outcome === 'interrupted_unknown')
      return { status: outcome, text: text.trim(), retryable }
    } finally {
      clearTimeout(phaseTimer)
      if (!deferred) releaseHold?.()
    }
  }

  return {
    get enabled() { return router.enabled },
    execute,
    executeSubsessionEvent,
    recordCatchup,
    readCatchup,
    consumeCatchup,
  }
}
