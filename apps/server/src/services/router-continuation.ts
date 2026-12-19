import { turnForgotMemory } from '../db/memory-privacy.ts'
import type { ContentBlock } from '@agentclientprotocol/sdk'
import type { SupportedLocale, TurnV2 } from '@hachimi/protocol'
import type { RouterContinuation, RouterSetup } from '../acp/router-acp-executor.ts'
import { readRouterPromptBody } from '../acp/router-profile.ts'
import { freezeHistory } from '../db/context-history.ts'
import { readTransaction, transaction } from '../db/database.ts'
import type { openDatabase } from '../db/database.ts'
import { memoryRevision } from '../db/memory-items.ts'
import { readBindingLocale, readUserLocale, saveBindingLocale } from '../db/workbench-state.ts'
import { listRouterAmbientExposures, recordRouterTopLevelAmbientExposures } from '../db/router-ambient.ts'
import type { RouterAmbientExposureEntry } from '../db/router-ambient.ts'
import { activateRouterProcess, confirmRouterDelivery, drainRouterDelivery, invalidateReadyRouter, prepareRouterDelivery, readRouterBinding, readRouterSession,
  restoreUnstartedRouter, invalidateRouterGeneration, routerStorageResult, routerFenceLive, settleRouterDelivery, startRouterDelivery } from '../db/router-sessions.ts'
import type { RouterCancellationProof, RouterOwner, RouterTarget } from '../db/router-sessions.ts'
import type { readTaskContext } from '../db/primary-read.ts'
import { updateRouterCompactedBinding } from '../db/router-context.ts'
import type { RouterIntentInput } from '../db/router-intent-input.ts'
import { readRouterHandback } from '../db/worker-handbacks.ts'
import type { VaultStore } from '../security/vault-store.ts'
import type { AttachmentStore } from './attachments.ts'
import type { GatewaySessionCache } from './gateway-session-cache.ts'
import { buildRouterEnvironmentProjection, hasRevokedAmbientExposure, routerDigest, projectRouterInput, routerPrivacy, routerPrivacyReduced } from './router-projection.ts'
import { routerEventPrompt, routerSessionPrompt } from './router-prompt.ts'
import { routerSeedMemory } from '../router-seed-memory.ts'
import { untilRouterAbort } from './router-lifetime.ts'
import { routerToolDeclarations } from './router-coord-server.ts'

export type RouterCachePlatform = {
  holdResident?(routerId: string, signal: AbortSignal): Promise<() => void>
  hasResident?(scope: string, processId: string | undefined): boolean
  cwd: string; backend: 'local' | 'socket'; fingerprint: string; available(): boolean; systemPromptAppend?: string
}

type Status = 'router_vps_purging' | 'completed' | 'failed' | 'cancelled' | 'interrupted_unknown'
type RouterAttempt = (input: {
  signal: AbortSignal
  blocks: ContentBlock[]
  continuation: RouterContinuation
  locale: SupportedLocale
  memoryRevision: number
  valid(): boolean
  prompting(): boolean
  disconnect(): void
}) => Promise<Status>

export function createRouterContinuation(db: ReturnType<typeof openDatabase>, options: {
  cache: GatewaySessionCache; platform: RouterCachePlatform; vault?: VaultStore; credentials?: readonly string[]
  attachments?: AttachmentStore; nudgeMemory?: (session: string) => void
  readCatchup?: (sessionId: string) => readonly string[]
  consumeCatchup?: (sessionId: string, consumed?: readonly string[]) => void
  semanticNow?: () => number
  semanticTimeZone?: string
  now?: () => number
}) {
  const { cache, platform, vault, credentials, attachments } = options
  const clockNow = options.now ?? Date.now
  const semanticClock = options.semanticNow || options.semanticTimeZone
    ? { now: options.semanticNow, timeZone: options.semanticTimeZone }
    : undefined
  const { cwd, backend } = platform
  const mcp = routerDigest(routerToolDeclarations)
  const digest = routerDigest([platform.fingerprint, platform.systemPromptAppend ?? readRouterPromptBody(), mcp])

  cache.registerRouterPrivacy((sessionId) => {
    const { projection, memory } = readRouterSession(db, sessionId)
    const binding = readRouterBinding(db, sessionId)
    const currentPrivacy = routerPrivacy(db, vault, clockNow())
    if (!platform.available()) invalidateReadyRouter(db, sessionId, 'router_policy_changed')
    else if (binding && ((projection && routerPrivacyReduced(db, binding.homeScope, memory, projection, currentPrivacy))
      || hasRevokedAmbientExposure(db, binding.homeScope, currentPrivacy))) {
      invalidateReadyRouter(db, sessionId, 'router_privacy_changed')
    }
  })

  async function runOwner(
    routerOwner: RouterOwner,
    signal: AbortSignal,
    recall: boolean,
    run: RouterAttempt,
    buildMode: (ctx: {
      seed: boolean
      previous: ReturnType<typeof readRouterSession>
      binding: ReturnType<typeof readRouterBinding>
      now: number
      coldReason?: string
      identity: { account: string; credential: string; reusable: boolean }
    }) => {
      stateless: true
    } | {
      stateless: false
      binding: ReturnType<typeof readRouterBinding>
      target: RouterTarget
      memoryRevision: number
      members: Array<{ messageId: string; seq: number }>
      reason?: string
      seed: boolean
      ambientExposures?: {
        delivered: readonly RouterAmbientExposureEntry[]
        backfill: readonly RouterAmbientExposureEntry[]
      }
      renderBlocks: (args: { localeChanged?: SupportedLocale; catchupNotices?: readonly string[] }) => Promise<ContentBlock[]> | ContentBlock[]
    },
    takeHold?: (release: () => void) => void,
    onCancellation?: (proof: RouterCancellationProof) => void,
  ): Promise<Status | 'stateless'> {
    const residentHold = await platform.holdResident?.(routerOwner.routerId, signal)
    let releaseHold = residentHold
    let releaseLifecycle: (() => void) | undefined
    try {
      const lifecycle = await cache.begin(signal)
      releaseLifecycle = lifecycle.release
      const lifetime = AbortSignal.any([signal, lifecycle.signal])
      lifetime.throwIfAborted()
      if (releaseHold && takeHold) {
        takeHold(releaseHold)
        releaseHold = undefined
      }
      if (!await untilRouterAbort(cache.allowRouter(backend), lifetime)) return 'router_vps_purging'
      const identity = await untilRouterAbort(cache.identity(backend), lifetime)
      if (!identity) return 'cancelled'
      const { account, credential, reusable } = identity
      async function verifyIdentity() {
        const current = await cache.identity(backend)
        return account === current.account && credential === current.credential && (!reusable || current.reusable)
      }
      lifetime.throwIfAborted()
      const locale = readUserLocale(db)
      const env = { ...identity, backend, cwd, digest, mcp }
      const epoch = routerOwner.kind === 'turn' ? routerOwner.task.runEpoch : routerOwner.epoch
      let coldReason: string | undefined
      for (;;) {
        lifetime.throwIfAborted()
        const now = clockNow()
        const plan = readTransaction(db, () => {
          const previous = readRouterSession(db, routerOwner.routerId)
          const binding = readRouterBinding(db, routerOwner.routerId)
          return buildMode({
            seed: !binding,
            previous,
            binding,
            now,
            coldReason,
            identity,
          })
        })
        if (plan.stateless) return 'stateless'
        const { binding, target, memoryRevision: promptExposedMemory, members, reason, seed, ambientExposures, renderBlocks } = plan
        const lease = prepareRouterDelivery(db, routerOwner, env, members, target, binding, reason)
        if (!lease) return 'interrupted_unknown'
        const controller = new AbortController()
        const roundSignal = AbortSignal.any([lifetime, controller.signal])
        let committed = false
        const privacyCurrent = () => !routerPrivacyReduced(db, lease.homeScope,
          seed && !committed ? Number.MAX_SAFE_INTEGER : promptExposedMemory, target.projection, routerPrivacy(db, vault, clockNow()))
        function valid() {
          if (roundSignal.aborted || !routerFenceLive(db, lease!)) return false
          if (privacyCurrent() && platform.available()) return true
          drainRouterDelivery(db, lease!, platform.available() ? 'router_privacy_changed' : 'router_policy_changed')
          controller.abort('policy_invalidation')
          return false
        }
        const invalidate = (why: string) => {
          drainRouterDelivery(db, lease, why)
          controller.abort('policy_invalidation')
        }
        const revoke = cache.watchRouter(lease.homeScope, () => { valid() })
        let timer: ReturnType<typeof setInterval> | undefined
        let expiry: ReturnType<typeof setTimeout> | undefined
        let resumeModelUnreported = false
        let sent = false
        let finished = false
        try {
          if (reason && binding) await untilRouterAbort(cache.prune(), lifetime)
          lifetime.throwIfAborted()
          const localeOwner = 'router:' + routerOwner.routerId
          const bindingLocale = seed ? undefined : readBindingLocale(db, localeOwner, lease.homeScope)
          const promptLocale = bindingLocale?.initial ?? locale
          const localeChanged = !seed && bindingLocale && bindingLocale.notified !== locale ? locale : undefined
          const catchup = !seed ? options.readCatchup?.(routerOwner.routerId) : undefined
          const blocks = await renderBlocks({ localeChanged, catchupNotices: catchup })
          if (!valid()) return 'cancelled'
          const storedBinding = seed ? undefined : binding
          const expected = storedBinding && { providerVersion: storedBinding.providerVersion, model: storedBinding.model, thought: storedBinding.thought }
          let process: Pick<RouterSetup, 'processId' | 'processGeneration'> | undefined
          let setup: RouterSetup | undefined
          let stored = false
          let drained = false
          let callMs: number | null = null
          let contextTokens: number | null = null
          let measuredContext: number | undefined
          function compactInvalidation() {
            if (!platform.available() || lifecycle.signal.aborted) return 'router_policy_changed'
            if (!privacyCurrent()) return 'router_privacy_changed'
            const current = readRouterBinding(db, routerOwner.routerId)
            if (!current || current.homeScope !== lease!.homeScope || current.status === 'draining'
              || (process && (current.processId !== process.processId
                || (current.processGeneration !== undefined && current.processGeneration !== process.processGeneration)))
              || current.version !== lease!.fence + Number(current.status === 'ready')) return 'router_binding_changed'
          }
          const exposedWatchIds = new Set(listRouterAmbientExposures(db, lease.homeScope).map(({ watchId }) => watchId))
          const expires = routerPrivacy(db, vault, now).permissions
            .filter(({ watch }) => Object.hasOwn(target.projection.radar, watch) || exposedWatchIds.has(watch)).map(({ expiry }) => expiry)
          const expiresIn = Math.min(...expires) - clockNow()
          if (expiresIn >= 0 && expiresIn <= 0x7fff_ffff) expiry = setTimeout(() => { valid() }, expiresIn + 1).unref()
          timer = setInterval(() => { valid() }, 250).unref()
          const status = await run({
            signal: roundSignal, blocks, locale: promptLocale, memoryRevision: promptExposedMemory, valid, prompting: () => sent, disconnect: () => controller.abort('transport_disconnected'),
            continuation: {
              scope: {
                format: 1, role: 'router', mode: 'coord', homeScope: lease.homeScope, fence: lease.fence, routerId: routerOwner.routerId,
                epoch, account: identity.account, credential: identity.credential, cwd, sessionId: storedBinding?.sessionId,
              },
              expected, residentHold, verifyIdentity, compactInvalidation, storageConfirmed: storedBinding?.storageConfirmed,
              cancelled(live, discard) {
                if (routerOwner.kind !== 'turn' || !sent || !setup || !onCancellation || roundSignal.reason !== 'user_cancel') return false
                onCancellation({ source: 'user_cancel', lease, processId: setup.processId, processGeneration: setup.processGeneration,
                  live: () => !seed && identity.reusable && live() && !turnForgotMemory(db, lease.homeScope, routerOwner.task.id) && !compactInvalidation(), discard })
                return !seed && !compactInvalidation()
              },
              onResumeModelUnreported() { resumeModelUnreported = true },
              activated(processId, processGeneration) {
                if (!activateRouterProcess(db, lease, processId)) throw new Error('router_delivery_owner_changed')
                process = { processId, processGeneration }
              },
              storageResult(receipt) {
                const reason = receipt && compactInvalidation()
                if (reason) invalidateRouterGeneration(db, lease, reason)
                else if (process) routerStorageResult(db, lease, process.processId, process.processGeneration, receipt)
              },
              observeContext(tokens) { measuredContext = tokens },
              beforePrompt(value) {
                if (routerOwner.kind === 'event' && db.prepare(
                  "SELECT 1 FROM turns WHERE session_id = ? AND source = 'router' AND execution_status = 'queued' LIMIT 1",
                ).get(routerOwner.routerId)) {
                  controller.abort('foreground_preempt')
                  throw new Error('router_event_yielded')
                }
                if (!valid()) throw new Error('router_delivery_owner_changed')
                if (ambientExposures && (ambientExposures.delivered.length > 0 || ambientExposures.backfill.length > 0)) {
                  const ownerTurnId = routerOwner.kind === 'turn' ? routerOwner.task.id : routerOwner.ownerTurnId
                  const recorded = recordRouterTopLevelAmbientExposures(
                    db, lease.homeScope, ambientExposures.delivered, ambientExposures.backfill, clockNow(), ownerTurnId,
                  )
                  if (!recorded || !valid()) {
                    drainRouterDelivery(db, lease, 'router_privacy_changed')
                    controller.abort('policy_invalidation')
                    throw new Error('router_delivery_owner_changed')
                  }
                }
                if (!startRouterDelivery(db, lease, value)) throw new Error('router_delivery_owner_changed')
                saveBindingLocale(db, localeOwner, lease.homeScope, locale)
                if (seed) options.consumeCatchup?.(routerOwner.routerId)
                else if (catchup?.length) options.consumeCatchup?.(routerOwner.routerId, catchup)
                process = value
                setup = value
                sent = true
              },
              captured(capture) {
                if (capture.outcome !== 'completed') return
                const physical = capture.calls.at(-1)
                if (physical && physical.rowid !== null && physical.inputTotal !== null && physical.output !== null) {
                  contextTokens = physical.inputTotal + physical.output
                }
                if (capture.calls.length || capture.acp.input !== null) callMs = Date.now()
              },
              settled(value, released) {
                stored = value
                drained = released
              },
              onCompactStarted() { options.nudgeMemory?.(routerOwner.routerId) },
              onCompacted(info) {
                updateRouterCompactedBinding(db, lease.homeScope, routerOwner.routerId, lease.fence, info.contextTokens, info.modelCallMs)
              },
              async verifyCompact() {
                const unchanged = await verifyIdentity().catch(() => false)
                return compactInvalidation() ?? (unchanged ? true : 'router_identity_changed')
              },
              watchCompact(onInvalid) {
                let disposed = false
                let compactTimer: ReturnType<typeof setInterval> | undefined
                let compactExpiry: ReturnType<typeof setTimeout> | undefined
                let unwatch: (() => void) | undefined
                const stop = () => {
                  if (disposed) return
                  disposed = true
                  clearInterval(compactTimer)
                  clearTimeout(compactExpiry)
                  unwatch?.()
                }
                let checking = false
                const check = () => {
                  if (disposed) return
                  const reason = compactInvalidation()
                  if (reason) {
                    stop()
                    onInvalid(reason)
                  } else if (!checking) {
                    checking = true
                    void verifyIdentity().catch(() => false).then((same) => {
                      checking = false
                      if (disposed) return
                      const changed = compactInvalidation() ?? (!same && 'router_identity_changed')
                      if (changed) { stop(); onInvalid(changed) }
                    })
                  }
                }
                unwatch = cache.watchRouter(lease.homeScope, () => { check() })
                const activeExposedWatchIds = new Set(listRouterAmbientExposures(db, lease.homeScope).map(({ watchId }) => watchId))
                const activeExpires = routerPrivacy(db, vault, clockNow()).permissions
                  .filter(({ watch }) => Object.hasOwn(target.projection.radar, watch) || activeExposedWatchIds.has(watch)).map(({ expiry }) => expiry)
                const activeExpiresIn = Math.min(...activeExpires) - clockNow()
                if (activeExpiresIn >= 0 && activeExpiresIn <= 0x7fff_ffff) {
                  compactExpiry = setTimeout(() => { check() }, activeExpiresIn + 1).unref()
                }
                compactTimer = setInterval(() => { check() }, 250).unref()
                return stop
              },
              invalidateBinding(reason) {
                invalidateRouterGeneration(db, lease, reason)
              },
            },
          })
          if (sent) {
            finished = true
            const unchanged = await verifyIdentity().catch(() => false)
            if (status === 'completed' && setup && unchanged && valid()) {
              const tokens = measuredContext ?? contextTokens
              const reason = routerOwner.kind === 'turn' && turnForgotMemory(db, lease.homeScope, routerOwner.task.id) ? 'router_self_forget' : !identity.reusable ? 'router_identity_unverified' : !stored ? 'router_storage_unconfirmed'
                : tokens === null || callMs === null ? 'router_context_unknown' : undefined
              committed = confirmRouterDelivery(db, lease, { ...setup, contextTokens: tokens, modelCallMs: callMs, reason })
              if (committed && !valid()) {
                invalidate('router_privacy_changed')
                return 'interrupted_unknown'
              }
            } else if (!unchanged || !privacyCurrent() || lifecycle.signal.aborted) {
              invalidate(!unchanged ? 'router_identity_changed' : !privacyCurrent() ? 'router_privacy_changed' : 'router_policy_changed')
              return 'interrupted_unknown'
            }
            if (status === 'interrupted_unknown' && drained) drainRouterDelivery(db, lease, 'router_prompt_unconfirmed_drained')
            return status
          }
          if (status === 'router_vps_purging' || (routerOwner.kind === 'event' && status === 'cancelled')) {
            if (storedBinding && routerFenceLive(db, lease) && privacyCurrent() && platform.available()) {
              finished = restoreUnstartedRouter(db, lease, storedBinding)
            }
            return status
          }
          if (seed || resumeModelUnreported || lifetime.aborted || status === 'interrupted_unknown' || !privacyCurrent()) return status
          coldReason = 'router_resume_setup_failed'
        } finally {
          clearInterval(timer)
          clearTimeout(expiry)
          revoke()
          if (!finished) transaction(db, () => settleRouterDelivery(db, routerOwner, sent ? 'unknown' : 'abandoned'))
        }
        // Each failed pre-prompt resume releases its scope and grant before the cold attempt.
        await untilRouterAbort(cache.prune(), lifetime)
      }
    } finally {
      releaseHold?.()
      releaseLifecycle?.()
    }
  }

  function commonReason(binding: ReturnType<typeof readRouterBinding>, previous: ReturnType<typeof readRouterSession>,
    currentPrivacy: Pick<RouterTarget['projection'], 'privacy' | 'vault' | 'radar'>, identity: { account: string; credential: string; reusable: boolean },
    watermarkConflict: boolean, coldReason?: string) {
    let reason = coldReason
    if (binding) {
      if (!identity.reusable || binding.account !== identity.account || binding.credential !== identity.credential) reason ??= 'router_identity_changed'
      if (binding.digest !== digest || binding.mcp !== mcp || binding.cwd !== cwd || binding.backend !== backend) reason ??= 'router_environment_changed'
      if (!previous.projection || routerPrivacyReduced(db, binding.homeScope, previous.memory, previous.projection, currentPrivacy)) reason ??= 'router_privacy_changed'
      if (!binding.storageConfirmed && !platform.hasResident?.(binding.homeScope, binding.processId)) reason ??= 'router_storage_unconfirmed'
      if (watermarkConflict) reason ??= 'router_watermark_changed'
    }
    return reason
  }

  const continueTurn = async (task: TurnV2, snapshot: ReturnType<typeof readTaskContext>, signal: AbortSignal,
    targets: RouterIntentInput['activeWorkers'], recall: boolean, run: RouterAttempt, takeHold?: (release: () => void) => void, onCancellation?: (proof: RouterCancellationProof) => void): Promise<Status | 'stateless'> => {
    const handback = readRouterHandback(db, task.id)
    return runOwner({ kind: 'turn', routerId: task.sessionId, task }, signal, recall, run, ({ previous, binding, now, coldReason, identity }) => {
      const input = projectRouterInput(db, task, snapshot, previous, now, vault, credentials)
      const watermarkConflict = handback
        ? previous.seq > input.target.seq || previous.settled > input.target.settled || previous.memory > input.target.memory
        : previous.seq >= input.target.seq || previous.settled > input.target.settled || previous.memory > input.target.memory
      if (handback && watermarkConflict) return { stateless: true as const }
      const reason = commonReason(binding, previous, input.privacy, identity, watermarkConflict, coldReason)
      const seed = !binding || Boolean(reason)
      const material = input.material(seed)
      const deliveredWatchIds = new Set(material.ambient.entries.map(({ watch }) => watch))
      const delivered = input.ambientExposures.filter(({ watchId }) => deliveredWatchIds.has(watchId))
      const backfill = seed
        ? []
        : input.ambientExposures.filter(({ watchId }) =>
          !deliveredWatchIds.has(watchId) && Boolean(previous.projection?.radar && Object.hasOwn(previous.projection.radar, watchId)))
      return {
        stateless: false as const,
        binding,
        target: input.target,
        memoryRevision: input.target.memory,
        members: input.members,
        reason,
        seed,
        ambientExposures: { delivered, backfill },
        renderBlocks: ({ localeChanged, catchupNotices }) => routerSessionPrompt({
          snapshot, material, sessionId: task.sessionId, seed, cancelledNotice: !seed && binding?.cancelledNotice,
          localeChanged, catchupNotices, attachments, controlTargets: targets, recall, handback,
          ...(semanticClock && { semanticClock }),
        }),
      }
    }, takeHold, onCancellation)
  }

  const continueEvent = async (input: {
    owner: Extract<RouterOwner, { kind: 'event' }>
    envelopeText: string
    signal: AbortSignal
    recall: boolean
    run: RouterAttempt
    takeHold?: (release: () => void) => void
  }): Promise<Status> => {
    const result = await runOwner(input.owner, input.signal, input.recall, input.run, ({ previous, binding, now, coldReason, identity }) => {
      const minQueued = db.prepare(`
        SELECT min(m.seq) AS seq FROM turns t JOIN messages m ON m.id = t.user_message_id
        WHERE t.session_id = ? AND t.source = 'router' AND t.execution_status = 'queued'
      `).get(input.owner.routerId)?.seq
      const maxPrimarySeq = Number(db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session_id = ?').get(input.owner.routerId)?.seq)
      const safeSeq = typeof minQueued === 'number' ? Math.min(maxPrimarySeq, minQueued - 1) : maxPrimarySeq
      const memRev = memoryRevision(db)
      const envProj = buildRouterEnvironmentProjection(db, input.owner.routerId, safeSeq, memRev, now, vault, credentials)
      const watermarkConflict = previous.memory > memRev
      const reason = commonReason(binding, previous, envProj.privacy, identity, watermarkConflict, coldReason)
      const seed = !binding || Boolean(reason)
      const historySource = seed ? freezeHistory(db, {
        id: input.owner.ownerTurnId,
        sessionId: input.owner.routerId,
        userMessageId: '',
        parentTurnId: null,
        dispatchKey: null,
        source: 'router',
        title: '',
        executionStatus: 'running',
        generation: 1,
        inputWatermarkSeq: safeSeq,
        memoryRevision: memRev,
        hasPendingApproval: false,
        runEpoch: input.owner.epoch,
        startedAtMs: now,
        endedAtMs: null,
        reason: null,
      }) : undefined
      const exposedMemoryRevisions = memRev !== previous.memory ? [previous.memory, memRev] : [memRev]
      const target: RouterTarget = {
        seq: previous.seq,
        settled: previous.settled,
        memory: previous.memory,
        ambient: previous.ambient,
        previousSeq: previous.seq,
        previousSettled: previous.settled,
        previousMemory: previous.memory,
        previousAmbient: previous.ambient,
        inputDigest: routerDigest(input.owner.ownerTurnId),
        tasksDigest: routerDigest(envProj.projection.tasks),
        projection: envProj.projection,
        exposedMemoryRevisions,
        ...(seed && { eventSeed: true }),
      }
      const reseed = seed || Boolean(binding?.reseedPending || previous.projection?.memoryIndexPending)
      const seededMem = routerSeedMemory(envProj.memory)
      const deltaMem = envProj.memory.filter((fact) =>
        previous.projection?.memory[envProj.memoryKey(fact)] !== envProj.projection.memory[envProj.memoryKey(fact)])
      const delivered = seed ? envProj.ambientExposures : []
      const backfill = seed
        ? []
        : envProj.ambientExposures.filter(({ watchId }) =>
          Boolean(previous.projection?.radar && Object.hasOwn(previous.projection.radar, watchId)))
      return {
        stateless: false as const,
        binding,
        target,
        memoryRevision: memRev,
        members: [{ messageId: input.owner.originMessageId, seq: input.owner.originSeq }],
        reason,
        seed,
        ambientExposures: { delivered, backfill },
        renderBlocks: ({ localeChanged, catchupNotices }) => routerEventPrompt({
          seed,
          recall: input.recall,
          localeChanged,
          catchupNotices,
          history: historySource,
          memory: reseed ? seededMem.memory : deltaMem,
          memoryIndex: reseed ? seededMem.memoryIndex : [],
          budgets: reseed ? seededMem.budgets : undefined,
          tasks: envProj.tasks,
          ambient: envProj.ambient,
          ambientRevision: envProj.ambientRevision,
          envelopeText: input.envelopeText,
          ...(semanticClock && { semanticClock }),
        }),
      }
    }, input.takeHold)
    return result === 'stateless' ? 'failed' : result
  }

  return Object.assign(continueTurn, { event: continueEvent }) as ((...args: Parameters<typeof continueTurn>) => ReturnType<typeof continueTurn>) & {
    event?: typeof continueEvent
  }
}
