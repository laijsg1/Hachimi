import type { ContentBlock } from '@agentclientprotocol/sdk'
import type { TurnV2 } from '@hachimi/protocol'
import type { RouterContinuation, RouterSetup } from '../acp/router-acp-executor.ts'
import { readRouterPromptBody } from '../acp/router-profile.ts'
import { readTransaction, transaction } from '../db/database.ts'
import type { openDatabase } from '../db/database.ts'
import { confirmRouterDelivery, drainRouterDelivery, invalidateReadyRouter, prepareRouterDelivery, readRouterBinding, readRouterSession,
  routerFenceLive, settleRouterDelivery, startRouterDelivery } from '../db/router-sessions.ts'
import type { readTaskContext } from '../db/primary-read.ts'
import { invalidateReadyRouterScope, updateRouterCompactedBinding } from '../db/router-context.ts'
import type { RouterIntentInput } from '../db/router-intent-input.ts'
import { readRouterHandback } from '../db/worker-handbacks.ts'
import type { VaultStore } from '../security/vault-store.ts'
import type { AttachmentStore } from './attachments.ts'
import type { GatewaySessionCache } from './gateway-session-cache.ts'
import { routerDigest, projectRouterInput, routerPrivacy, routerPrivacyReduced } from './router-projection.ts'
import { routerSessionPrompt } from './router-prompt.ts'
import { routerToolDeclarations } from './router-coord-server.ts'

export type RouterCachePlatform = {
  cwd: string; backend: 'local' | 'socket'; fingerprint: string; available(): boolean; systemPromptAppend?: string
}

type Status = 'completed' | 'failed' | 'cancelled' | 'interrupted_unknown'
type RouterAttempt = (input: {
  signal: AbortSignal
  blocks: ContentBlock[]
  continuation: RouterContinuation
  valid(): boolean
  prompting(): boolean
  disconnect(): void
}) => Promise<Status>

export function createRouterContinuation(db: ReturnType<typeof openDatabase>, options: {
  cache: GatewaySessionCache; platform: RouterCachePlatform; vault?: VaultStore; credentials?: readonly string[]
  attachments?: AttachmentStore
}) {
  const { cache, platform, vault, credentials, attachments } = options
  const { cwd, backend } = platform
  const mcp = routerDigest(routerToolDeclarations)
  const digest = routerDigest([platform.fingerprint, platform.systemPromptAppend ?? readRouterPromptBody(), mcp])

  cache.registerRouterPrivacy((sessionId) => {
    const previous = readRouterSession(db, sessionId).projection
    if (!platform.available()) invalidateReadyRouter(db, sessionId, 'router_policy_changed')
    else if (previous && routerPrivacyReduced(previous, routerPrivacy(db, vault, Date.now()))) {
      invalidateReadyRouter(db, sessionId, 'router_privacy_changed')
    }
  })

  return async (task: TurnV2, snapshot: ReturnType<typeof readTaskContext>, signal: AbortSignal,
    targets: RouterIntentInput['activeWorkers'], recall: boolean, run: RouterAttempt): Promise<Status | 'stateless'> => {
    const handback = readRouterHandback(db, task.id)
    const lifecycle = await cache.begin()
    try {
      const lifetime = AbortSignal.any([signal, lifecycle.signal])
      lifetime.throwIfAborted()
      if (!await cache.allowRouter(backend)) return 'failed'
      const identity = await cache.identity(backend)
      async function verifyIdentity() {
        const current = await cache.identity(backend)
        return identity.account === current.account && identity.credential === current.credential
      }
      lifetime.throwIfAborted()
      const env = { ...identity, backend, cwd, digest, mcp }
      let coldReason: string | undefined
      for (;;) {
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
            if (!previous.projection || routerPrivacyReduced(previous.projection, input.target.projection)) reason ??= 'router_privacy_changed'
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
        const privacyCurrent = () => !routerPrivacyReduced(target.projection, routerPrivacy(db, vault, Date.now()))
        function valid() {
          if (roundSignal.aborted || !routerFenceLive(db, lease!)) return false
          if (privacyCurrent() && platform.available()) return true
          drainRouterDelivery(db, lease!, 'router_policy_changed')
          controller.abort()
          return false
        }
        const invalidate = (why: string) => {
          drainRouterDelivery(db, lease, why)
          controller.abort()
        }
        const revoke = cache.watchRouter(lease.homeScope, () => { valid() })
        let timer: ReturnType<typeof setInterval> | undefined
        let expiry: ReturnType<typeof setTimeout> | undefined
        let sent = false
        let finished = false
        try {
          if (reason && binding) await cache.prune()
          const blocks = await routerSessionPrompt({ snapshot, material, sessionId: task.sessionId, seed, attachments, controlTargets: targets, recall, handback })
          if (!valid()) return 'cancelled'
          const storedBinding = seed ? undefined : binding
          const expected = storedBinding && { providerVersion: storedBinding.providerVersion, model: storedBinding.model, thought: storedBinding.thought }
          let setup: RouterSetup | undefined
          let stored = false
          let drained = false
          let callMs: number | null = null
          let contextTokens: number | null = null
          let measuredContext: number | undefined
          const expires = routerPrivacy(db, vault, now).permissions
            .filter(({ watch }) => Object.hasOwn(target.projection.radar, watch)).map(({ expiry }) => expiry)
          const expiresIn = Math.min(...expires) - Date.now()
          if (expiresIn >= 0 && expiresIn <= 0x7fff_ffff) expiry = setTimeout(() => { valid() }, expiresIn + 1).unref()
          timer = setInterval(() => { valid() }, 250).unref()
          const status = await run({
            signal: roundSignal, blocks, valid, prompting: () => sent, disconnect: () => controller.abort(),
            continuation: {
              scope: {
                format: 1, role: 'router', mode: 'coord', homeScope: lease.homeScope, fence: lease.fence, routerId: task.sessionId,
                epoch: task.runEpoch, account: identity.account, credential: identity.credential, cwd, sessionId: storedBinding?.sessionId,
              },
              expected, verifyIdentity,
              observeContext(tokens) { measuredContext = tokens },
              beforePrompt(value) {
                if (!valid() || !startRouterDelivery(db, lease, value)) throw new Error('router_delivery_owner_changed')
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
              settled(value, released) { stored = value; drained = released },
              onCompacted(info) {
                updateRouterCompactedBinding(db, lease.homeScope, task.sessionId, info.contextTokens, info.modelCallMs)
              },
              async verifyCompact() {
                if (!platform.available() || !await verifyIdentity()) return false
                const currentBinding = readRouterBinding(db, task.sessionId)
                return Boolean(currentBinding && currentBinding.homeScope === lease.homeScope
                  && currentBinding.status === 'ready' && privacyCurrent())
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
                const check = () => {
                  if (disposed) return
                  const currentBinding = readRouterBinding(db, task.sessionId)
                  if (currentBinding?.homeScope === lease.homeScope && currentBinding.status === 'ready'
                    && privacyCurrent() && platform.available()) return
                  stop()
                  onInvalid()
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
                invalidateReadyRouterScope(db, lease.homeScope, task.sessionId, reason)
              },
            },
          })
          if (sent) {
            finished = true
            const unchanged = await verifyIdentity()
            if (status === 'completed' && setup && unchanged && valid()) {
              const tokens = measuredContext ?? contextTokens
              const reason = !identity.reusable ? 'router_identity_unverified' : !stored ? 'router_storage_unconfirmed'
                : tokens === null || callMs === null ? 'router_context_unknown' : undefined
              confirmRouterDelivery(db, lease, { ...setup, contextTokens: tokens, modelCallMs: callMs, reason })
            } else if (!unchanged || !privacyCurrent() || lifecycle.signal.aborted) {
              invalidate('router_policy_changed')
              return 'interrupted_unknown'
            }
            if (status === 'interrupted_unknown' && drained) drainRouterDelivery(db, lease, 'router_prompt_unconfirmed_drained')
            return status
          }
          if (seed || lifetime.aborted || status === 'interrupted_unknown' || !privacyCurrent()) return status
          coldReason = 'router_resume_setup_failed'
        } finally {
          clearInterval(timer)
          clearTimeout(expiry)
          revoke()
          if (!finished) transaction(db, () => settleRouterDelivery(db, task, sent ? 'unknown' : 'abandoned'))
        }
        // Each failed pre-prompt resume releases its scope and grant before the cold attempt.
        await cache.prune()
      }
    } finally {
      lifecycle.release()
    }
  }
}
