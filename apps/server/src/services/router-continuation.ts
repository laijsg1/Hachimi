import { turnForgotMemory } from '../db/memory-privacy.ts'
import type { ContentBlock } from '@agentclientprotocol/sdk'
import type { SupportedLocale, TurnV2 } from '@hachimi/protocol'
import type { RouterContinuation, RouterSetup } from '../acp/router-acp-executor.ts'
import { readRouterPromptBody } from '../acp/router-profile.ts'
import { readTransaction, transaction } from '../db/database.ts'
import type { openDatabase } from '../db/database.ts'
import { readBindingLocale, readUserLocale, saveBindingLocale } from '../db/workbench-state.ts'
import { activateRouterProcess, confirmRouterDelivery, drainRouterDelivery, invalidateReadyRouter, prepareRouterDelivery, readRouterBinding, readRouterSession,
  restoreUnstartedRouter, invalidateRouterGeneration, routerStorageResult, routerFenceLive, settleRouterDelivery, startRouterDelivery } from '../db/router-sessions.ts'
import type { RouterCancellationProof } from '../db/router-sessions.ts'
import type { readTaskContext } from '../db/primary-read.ts'
import { updateRouterCompactedBinding } from '../db/router-context.ts'
import type { RouterIntentInput } from '../db/router-intent-input.ts'
import { readRouterHandback } from '../db/worker-handbacks.ts'
import type { VaultStore } from '../security/vault-store.ts'
import type { AttachmentStore } from './attachments.ts'
import type { GatewaySessionCache } from './gateway-session-cache.ts'
import { routerDigest, projectRouterInput, routerPrivacy, routerPrivacyReduced } from './router-projection.ts'
import { routerSessionPrompt } from './router-prompt.ts'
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
  valid(): boolean
  prompting(): boolean
  disconnect(): void
}) => Promise<Status>

export function createRouterContinuation(db: ReturnType<typeof openDatabase>, options: {
  cache: GatewaySessionCache; platform: RouterCachePlatform; vault?: VaultStore; credentials?: readonly string[]
  attachments?: AttachmentStore; nudgeMemory?: (session: string) => void
}) {
  const { cache, platform, vault, credentials, attachments } = options
  const { cwd, backend } = platform
  const mcp = routerDigest(routerToolDeclarations)
  const digest = routerDigest([platform.fingerprint, platform.systemPromptAppend ?? readRouterPromptBody(), mcp])

  cache.registerRouterPrivacy((sessionId) => {
    const { projection, memory } = readRouterSession(db, sessionId)
    const binding = readRouterBinding(db, sessionId)
    if (!platform.available()) invalidateReadyRouter(db, sessionId, 'router_policy_changed')
    else if (binding && projection && routerPrivacyReduced(db, binding.homeScope, memory, projection, routerPrivacy(db, vault, Date.now()))) {
      invalidateReadyRouter(db, sessionId, 'router_privacy_changed')
    }
  })

  return async (task: TurnV2, snapshot: ReturnType<typeof readTaskContext>, signal: AbortSignal,
    targets: RouterIntentInput['activeWorkers'], recall: boolean, run: RouterAttempt, takeHold?: (release: () => void) => void, onCancellation?: (proof: RouterCancellationProof) => void): Promise<Status | 'stateless'> => {
    const residentHold = await platform.holdResident?.(task.sessionId, signal)
    let releaseHold = residentHold
    let releaseLifecycle: (() => void) | undefined
    try {
      const handback = readRouterHandback(db, task.id)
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
      let coldReason: string | undefined
      for (;;) {
        lifetime.throwIfAborted()
        const now = Date.now()
        const plan = readTransaction(db, () => {
          const previous = readRouterSession(db, task.sessionId)
          const binding = readRouterBinding(db, task.sessionId)
          const input = projectRouterInput(db, task, snapshot, previous, now, vault, credentials)
          const watermarkConflict = handback
            ? previous.seq > input.target.seq || previous.settled > input.target.settled || previous.memory > input.target.memory
            : previous.seq >= input.target.seq || previous.settled > input.target.settled || previous.memory > input.target.memory
          if (handback && watermarkConflict) return { stateless: true as const }
          let reason = coldReason
          if (binding) {
            if (!identity.reusable || binding.account !== identity.account || binding.credential !== identity.credential) reason ??= 'router_identity_changed'
            if (binding.digest !== digest || binding.mcp !== mcp || binding.cwd !== cwd || binding.backend !== backend) reason ??= 'router_environment_changed'
            if (!previous.projection || routerPrivacyReduced(db, binding.homeScope, previous.memory, previous.projection, input.target.projection)) reason ??= 'router_privacy_changed'
            if (!binding.storageConfirmed && !platform.hasResident?.(binding.homeScope, binding.processId)) reason ??= 'router_storage_unconfirmed'
            if (watermarkConflict) reason ??= 'router_watermark_changed'
          }
          const seed = !binding || Boolean(reason)
          return { stateless: false as const, binding, target: input.target, members: input.members, material: input.material(seed), reason, seed }
        })
        if (plan.stateless) return 'stateless'
        const { binding, target, members, material, reason, seed } = plan
        const lease = prepareRouterDelivery(db, task, env, members, target, binding, reason)
        if (!lease) return 'interrupted_unknown'
        const controller = new AbortController()
        const roundSignal = AbortSignal.any([lifetime, controller.signal])
        let committed = false
        const privacyCurrent = () => !routerPrivacyReduced(db, lease.homeScope,
          seed && !committed ? Number.MAX_SAFE_INTEGER : target.memory, target.projection, routerPrivacy(db, vault, Date.now()))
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
          const localeOwner = 'router:' + task.sessionId
          const bindingLocale = seed ? undefined : readBindingLocale(db, localeOwner, lease.homeScope)
          const promptLocale = bindingLocale?.initial ?? locale
          const localeChanged = !seed && bindingLocale && bindingLocale.notified !== locale ? locale : undefined
          const blocks = await routerSessionPrompt({ snapshot, material, sessionId: task.sessionId, seed, cancelledNotice: !seed && binding?.cancelledNotice, localeChanged, attachments, controlTargets: targets, recall, handback })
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
            const current = readRouterBinding(db, task.sessionId)
            if (!current || current.homeScope !== lease!.homeScope || current.status === 'draining'
              || (process && (current.processId !== process.processId
                || (current.processGeneration !== undefined && current.processGeneration !== process.processGeneration)))
              || current.version !== lease!.fence + Number(current.status === 'ready')) return 'router_binding_changed'
          }
          const expires = routerPrivacy(db, vault, now).permissions
            .filter(({ watch }) => Object.hasOwn(target.projection.radar, watch)).map(({ expiry }) => expiry)
          const expiresIn = Math.min(...expires) - Date.now()
          if (expiresIn >= 0 && expiresIn <= 0x7fff_ffff) expiry = setTimeout(() => { valid() }, expiresIn + 1).unref()
          timer = setInterval(() => { valid() }, 250).unref()
          const status = await run({
            signal: roundSignal, blocks, locale: promptLocale, valid, prompting: () => sent, disconnect: () => controller.abort('transport_disconnected'),
            continuation: {
              scope: {
                format: 1, role: 'router', mode: 'coord', homeScope: lease.homeScope, fence: lease.fence, routerId: task.sessionId,
                epoch: task.runEpoch, account: identity.account, credential: identity.credential, cwd, sessionId: storedBinding?.sessionId,
              },
              expected, residentHold, verifyIdentity, compactInvalidation, storageConfirmed: storedBinding?.storageConfirmed,
              cancelled(live, discard) {
                if (!sent || !setup || !onCancellation || roundSignal.reason !== 'user_cancel') return false
                onCancellation({ source: 'user_cancel', lease, processId: setup.processId, processGeneration: setup.processGeneration,
                  live: () => !seed && identity.reusable && live() && !turnForgotMemory(db, lease.homeScope, task.id) && !compactInvalidation(), discard })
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
                if (!valid() || !startRouterDelivery(db, lease, value)) throw new Error('router_delivery_owner_changed')
                saveBindingLocale(db, localeOwner, lease.homeScope, locale)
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
              onCompactStarted() { options.nudgeMemory?.(task.sessionId) },
              onCompacted(info) {
                updateRouterCompactedBinding(db, lease.homeScope, task.sessionId, lease.fence, info.contextTokens, info.modelCallMs)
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
                const activeExpires = routerPrivacy(db, vault, Date.now()).permissions
                  .filter(({ watch }) => Object.hasOwn(target.projection.radar, watch)).map(({ expiry }) => expiry)
                const activeExpiresIn = Math.min(...activeExpires) - Date.now()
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
              const reason = turnForgotMemory(db, lease.homeScope, task.id) ? 'router_self_forget' : !identity.reusable ? 'router_identity_unverified' : !stored ? 'router_storage_unconfirmed'
                : tokens === null || callMs === null ? 'router_context_unknown' : undefined
              committed = confirmRouterDelivery(db, lease, { ...setup, contextTokens: tokens, modelCallMs: callMs, reason })
            } else if (!unchanged || !privacyCurrent() || lifecycle.signal.aborted) {
              invalidate(!unchanged ? 'router_identity_changed' : !privacyCurrent() ? 'router_privacy_changed' : 'router_policy_changed')
              return 'interrupted_unknown'
            }
            if (status === 'interrupted_unknown' && drained) drainRouterDelivery(db, lease, 'router_prompt_unconfirmed_drained')
            return status
          }
          if (status === 'router_vps_purging') {
            if (storedBinding && valid()) {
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
          if (!finished) transaction(db, () => settleRouterDelivery(db, task, sent ? 'unknown' : 'abandoned'))
        }
        // Each failed pre-prompt resume releases its scope and grant before the cold attempt.
        await untilRouterAbort(cache.prune(), lifetime)
      }
    } finally {
      releaseHold?.()
      releaseLifecycle?.()
    }
  }
}
