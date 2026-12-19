import { hasExternalForget } from '../db/memory-privacy.ts'
import { taskChainId, chainHasUnavailableUploads } from '../db/task-chains.ts'
import { originSequence, wasPreviousTurnCompact } from '../db/primary-read.ts'
import { workerMemoryChanges } from '../db/memory-diff.ts'
import { workerMemoryAt, workerMemoryPrivacyRevision } from '../db/memory-items.ts'
import { readBindingLocale, readUserLocale, saveBindingLocale } from '../db/workbench-state.ts'
import { checked, memoryBlocks, memoryUpdateBlocks } from './prompt-blocks.ts'
import { statSync } from 'node:fs'
import type { ContentBlock, McpServer } from '@agentclientprotocol/sdk'
import type { SupportedLocale, TurnV2 } from '@hachimi/protocol'
import type { WorkerContinuation } from '../acp/agent-executor.ts'
import { formatWorkbenchSystemPrompt } from '../acp/local-profile.ts'
import { workerActivationSchema } from '../acp/worker-cache-scope.ts'
import type { openDatabase } from '../db/database.ts'
import { claimCompactWorkerBinding, claimWorkerBinding, readyWorkerBinding, committedWorkerMemoryRevision, exposedWorkerMemoryRevision, recordWorkerMemoryTarget, rebindWorkerDelivery, recordWorkerQuiescence, restoreUnsentWorkerBinding, startWorkerDelivery, workerCapsule, workerFenceLive } from '../db/session-bindings.ts'
import type { BindingFence, BindingEnvironment, StoredBinding } from '../db/session-bindings.ts'
import { readCustomContext } from '../proactive/context-assembler.ts'
import type { RoutingContext } from './adaptive-model-router.ts'
import { formatMcpCapabilitySignature, hash, canonicalJson, mcpAuthorizationTightened } from './broker-tools.ts'
import type { GatewaySessionCache } from './gateway-session-cache.ts'
import type { prepareWorkerAttempt } from './worker-attempt-environment.ts'
import type { createWorkerModelRouting } from './worker-model-routing.ts'

type Environment = Exclude<Awaited<ReturnType<typeof prepareWorkerAttempt>>, { error: string }>
export const workerEnvironmentDigest = (value: unknown) => hash(canonicalJson(JSON.parse(JSON.stringify(value))))

export function estimateContextBlocksTokens(blocks: readonly ContentBlock[]) {
  return blocks.reduce((sum, block) => sum + (block.type === 'image' || block.type === 'resource' ? 1500
    : Buffer.byteLength(block.type === 'text' ? block.text : JSON.stringify(block))), 0)
}

export function directoryIdentity(path: string) {
  const { dev, ino } = statSync(path, { bigint: true })
  return [path, String(dev), String(ino)]
}

export function workerBindingMismatch(previous: StoredBinding, env: BindingEnvironment, now: number,
  limits: GatewaySessionCache['limits'], estimatedDelta: number, reusable: boolean) {
  if (!reusable || previous.account_id !== env.account || previous.credential_fingerprint !== env.credential) return 'worker_account_changed'
  if (previous.storage_backend !== env.backend || previous.tool_profile !== env.profile) return 'worker_profile_changed'
  if (previous.cwd !== env.cwd || previous.project_identity !== env.project) return 'worker_directory_changed'
  if (mcpAuthorizationTightened(previous.mcp_signature, env.mcp) || previous.environment_digest !== env.digest) return 'worker_permissions_changed'
  if (previous.status !== 'ready' || !previous.agy_session_id || !previous.negotiated_model) return 'worker_session_unconfirmed'
  if (!env.reportScope || previous.report_scope === env.reportScope || previous.report_scope === '') return 'worker_report_scope_invalid'
  if (previous.last_model_call_ms === null || previous.last_model_call_ms > now || now - previous.last_model_call_ms > limits.idleMs) return 'worker_idle_timeout'
  if (previous.estimated_context_tokens === null || previous.estimated_context_tokens + estimatedDelta > limits.contextTokens) return 'worker_context_limit'
}

export async function prepareWorkerContinuation(options: {
  db: ReturnType<typeof openDatabase>; cache: GatewaySessionCache; task: TurnV2; attempt: number; environment: Environment
  routing: ReturnType<typeof createWorkerModelRouting>; routingContext: RoutingContext; mcpServers: McpServer[]; mcpSignature?: string
  delta: (postCompact: boolean, localeChanged?: SupportedLocale, currentIdentity?: { account: string; credential: string }) => Promise<ContentBlock[]>
  seed: (capsule?: string, trusted?: Awaited<ReturnType<typeof readCustomContext>>,
    visibleMemory?: ReturnType<typeof workerMemoryAt>, currentIdentity?: { account: string; credential: string }) => Promise<ContentBlock[]>
  deltaText: string | ((currentIdentity: { account: string; credential: string }) => string); signal: AbortSignal; revoke: () => void; replaces?: BindingFence; workspace: string
}) {
  const { db, cache, task, attempt, environment, routing, signal, replaces } = options
  const { cwd, reportScope, activeExecutor, project, projectExecution, input } = environment
  const backend = activeExecutor.sessionCacheBackend
  if (!backend) throw new Error('worker_cache_backend_unavailable')
  const chain = taskChainId(db, task.id)
  if (!chain) throw new Error('worker_task_chain_missing')
  const unavailableUploads = chainHasUnavailableUploads(db, chain, task)
  const identity = await cache.identity(backend)
  const trusted = await readCustomContext(options.workspace, 'agents')
  const locale = readUserLocale(db)
  let incompatible: string | undefined
  const { claimed, previous, lease, env, privacy, estimatedDelta } = await cache.withChainDirLock(chain,
    () => cache.prepareChainDir(chain, task.id, environment.ensureDirectory, () => {
      const privacy = workerMemoryPrivacyRevision(db)
      const environmentDigest = workerEnvironmentDigest([cache.policyFingerprint(), trusted, directoryIdentity(cwd), cache.systemPromptAppend, input.desktop, input.allowDesktop, input.allowWorkbenchTools])
      const env: BindingEnvironment = {
        ...identity, backend, cwd, reportScope, profile: project ? 'project' : 'scoped',
        project: project && projectExecution ? workerEnvironmentDigest([
          directoryIdentity(cwd), projectExecution.repository(cwd), projectExecution.roots.map(directoryIdentity),
        ]) : null,
        mcp: options.mcpSignature ?? formatMcpCapabilitySignature({ v: 2, connectors: {}, serverNames: {} }),
        digest: environmentDigest,
      }
      const resolvedDeltaText = typeof options.deltaText === 'function' ? options.deltaText(identity) : options.deltaText
      const inputDigest = workerEnvironmentDigest([task.userMessageId, originSequence(db, task), resolvedDeltaText, input.attachmentIds])
      const estimatedDelta = estimateContextBlocksTokens([{ type: 'text', text: resolvedDeltaText }])
      const now = Date.now()
      signal.throwIfAborted()
      const maxAttempt = Number(db.prepare('SELECT coalesce(max(attempt_no), 0) AS n FROM session_deliveries WHERE turn_id = ? AND generation = ?')
        .get(task.id, task.generation)?.n ?? 0)
      const deliveryAttempt = Math.max(attempt, maxAttempt + 1)
      function mismatch(binding: StoredBinding) {
        if (hasExternalForget(db, binding.committed_privacy_revision ?? 0, binding.home_scope, exposedWorkerMemoryRevision(db, binding.home_scope))) return 'worker_privacy_changed'
        return workerBindingMismatch(binding, env, now, cache.limits, estimatedDelta, identity.reusable)
          ?? (unavailableUploads ? 'worker_attachment_scope_changed' : undefined)
          ?? (!routing.canResume(binding.negotiated_model ?? '', binding.thought_level ?? '') ? 'worker_model_changed' : undefined)
      }
      const candidate = readyWorkerBinding(db, chain)
      if (candidate) incompatible = mismatch(candidate)
      if (candidate && (incompatible === 'worker_privacy_changed' || incompatible === 'worker_account_changed' || incompatible === 'worker_permissions_changed')) {
        db.prepare("UPDATE session_bindings SET status='invalid',invalidation_reason=?,version=version+1 WHERE home_scope=? AND version=? AND auto_compact_epoch IS NULL")
          .run(incompatible, candidate.home_scope, candidate.version)
        return undefined
      }
      signal.throwIfAborted()
      const claimed = replaces ? undefined : claimWorkerBinding(db, task, deliveryAttempt, env, { inputDigest, accept: mismatch })
      const previous = claimed?.previous
      const lease = replaces ? rebindWorkerDelivery(db, replaces, task, deliveryAttempt, env, inputDigest) : claimed?.lease
      if (!lease) throw new Error('worker_session_claim_conflict')
      return { claimed, previous, lease, env, privacy, estimatedDelta }
    }))
  if (backend === 'local') {
    const discard = replaces?.homeScope ?? claimed?.invalidated
    if (discard) await cache.local.purge(discard)
  }
  const candidate = previous?.agy_session_id ?? undefined
  const model = previous?.negotiated_model
  const thought = previous?.thought_level ?? ''
  const postCompact = Boolean(
    previous?.memory_reseed_pending === 1 || (previous?.auto_compacted_at_ms !== null && previous?.auto_compacted_at_ms !== undefined
      && previous.last_model_call_ms !== null && previous.auto_compacted_at_ms >= previous.last_model_call_ms)
    || wasPreviousTurnCompact(db, task),
  )
  const localeOwner = 'worker:' + lease.chainId
  const bindingLocale = previous ? readBindingLocale(db, localeOwner, lease.homeScope) : undefined
  const promptLocale = bindingLocale?.initial ?? locale
  const localeChanged = bindingLocale && bindingLocale.notified !== locale ? locale : undefined
  const systemPromptAppend = cache.systemPromptAppend
    ? formatWorkbenchSystemPrompt(cache.systemPromptAppend, promptLocale)
    : undefined
  const activation = workerActivationSchema.parse({
    format: 1, role: 'worker', mode: env.profile, homeScope: lease.homeScope, chainId: lease.chainId,
    fence: lease.fence, epoch: task.runEpoch,
    ...(previous?.last_run_epoch && { expectedEpoch: previous.last_run_epoch }),
    account: env.account, credential: env.credential,
    sessionId: candidate, preserveSnapshot: Boolean(candidate), cwd, reportScope, mcpServers: options.mcpServers, systemPromptAppend,
  })
  const exposedRevision = candidate ? Math.max(task.memoryRevision, exposedWorkerMemoryRevision(db, lease.homeScope)) : Number.MAX_SAFE_INTEGER
  const externalForget = () => hasExternalForget(db, privacy, lease.homeScope, exposedRevision)
  const privacySignal = new AbortController()
  const unwatch = cache.watchResume(lease.homeScope, () => {
    options.revoke()
    privacySignal.abort()
  })
  const executionSignal = AbortSignal.any([signal, privacySignal.signal])
  let deliveredDelta = estimatedDelta
  let retrySetup = false
  let drained = true
  const continuation: WorkerContinuation = {
    activation,
    expected: candidate && model ? { model, thought, providerVersion: previous.provider_version, route: routing.resumeRoute(model, thought) } : undefined,
    async verifyIdentity() {
      const current = await cache.identity(backend)
      return current.account === env.account && current.credential === env.credential
    },
    async blocks(kind) {
      const currentBefore = await cache.identity(backend)
      if (currentBefore.account !== env.account || currentBefore.credential !== env.credential) throw new Error('worker_identity_changed')
      if (externalForget()) throw new Error('worker_privacy_changed')
      const capsule = () => workerCapsule(db, lease.chainId, task,
        !['worker_privacy_changed', 'worker_account_changed', 'worker_permissions_changed', 'worker_profile_changed', 'worker_attachment_scope_changed'].includes(incompatible ?? ''))
      const committed = committedWorkerMemoryRevision(db, lease.homeScope)
      const effective = Math.max(task.memoryRevision, committed)
      const seed = () => options.seed(capsule(), trusted, workerMemoryAt(db, effective), currentBefore)
      const update = kind === 'delta' && !postCompact
        ? memoryUpdateBlocks(workerMemoryChanges(db, lease.homeScope, committed, effective)) : []
      const updateBytes = update.reduce((n, block) => n + Buffer.byteLength(block.text), 0)
      recordWorkerMemoryTarget(db, lease, effective, privacy, updateBytes, kind === 'seed' || postCompact)
      const blocks = checked(kind === 'seed' ? await seed()
        : [...(postCompact ? memoryBlocks(workerMemoryAt(db, effective)) : update), ...await options.delta(postCompact, localeChanged, currentBefore)])
      if (kind === 'delta') deliveredDelta = estimateContextBlocksTokens(blocks)
      if (kind === 'delta' && (previous?.estimated_context_tokens == null
        || previous.estimated_context_tokens + deliveredDelta > cache.limits.contextTokens)) {
        throw new Error('worker_delta_context_limit')
      }
      const current = await cache.identity(backend)
      if (current.account !== env.account || current.credential !== env.credential) throw new Error('worker_identity_changed')
      if (externalForget()) throw new Error('worker_privacy_changed')
      return blocks
    },
    onPrepared() {
      if (!workerFenceLive(db, lease)) throw new Error('worker_session_fence_lost')
    },
    beforePrompt(setup) {
      executionSignal.throwIfAborted()
      if (externalForget()) throw new Error('worker_privacy_changed')
      if (!startWorkerDelivery(db, lease, setup)) throw new Error('worker_delivery_fence_lost')
      saveBindingLocale(db, localeOwner, lease.homeScope, locale)
      drained = false
    },
    onQuiescent(result) {
      unwatch?.()
      drained = result.drained
      retrySetup = Boolean(!result.nonRetryable && (candidate || externalForget()) && !result.sent && result.drained && !signal.aborted)
      if (previous && !result.sent && result.drained && result.cached !== false && !externalForget()) {
        restoreUnsentWorkerBinding(db, lease, previous)
        return
      }
      if (!result.cached || !result.drained || !result.setup || !identity.reusable || externalForget()) return
      const resumedFallback = Boolean(previous && result.setup.path === 'resume')
      const modelCallMs = result.modelCallMs ?? (resumedFallback ? (previous!.last_model_call_ms ?? Date.now()) : undefined)
      const physical = result.usage?.calls.filter(({ rowid, inputTotal, output }) => rowid !== null && inputTotal !== null && output !== null).at(-1)
      const contextTokens = result.contextTokens ?? (physical ? physical.inputTotal! + physical.output!
        : (resumedFallback && previous!.estimated_context_tokens !== null ? previous!.estimated_context_tokens + deliveredDelta : undefined))
      if (!modelCallMs || contextTokens === undefined || !Number.isSafeInteger(contextTokens)) return
      recordWorkerQuiescence(db, lease, { ...result.setup, modelCallMs, contextTokens })
    },
  }
  return { continuation, signal: executionSignal, unwatch, outcome: () => ({ drained, privacyChanged: externalForget(), retrySetup: retrySetup ? lease : undefined }) }
}

export async function prepareCompactContinuation(options: {
  db: ReturnType<typeof openDatabase>; cache: GatewaySessionCache; task: TurnV2; attempt: number; environment: Environment
  routing: ReturnType<typeof createWorkerModelRouting>; compactInstructions: string; signal: AbortSignal; workspace: string
  mcpSignature?: string; currentMcpSignature?: () => Promise<string | undefined> | string | undefined
}) {
  const { db, cache, task, attempt, environment, routing, compactInstructions, signal } = options
  const { cwd, reportScope, activeExecutor, project, projectExecution, input } = environment
  const backend = activeExecutor.sessionCacheBackend
  if (!backend) return { kind: 'cold' as const, reason: 'worker_cache_backend_unavailable' }
  const chain = taskChainId(db, task.id)
  if (!chain) return { kind: 'cold' as const, reason: 'worker_task_chain_missing' }
  const unavailableUploads = chainHasUnavailableUploads(db, chain, task)
  const identity = await cache.identity(backend)
  const trusted = await readCustomContext(options.workspace, 'agents')
  const latestMessageInput = db.prepare(`
    SELECT i.desktop, i.allow_desktop, i.allow_workbench_tools
    FROM task_chain_turns c JOIN turns t ON t.id = c.turn_id JOIN turn_inputs i ON i.turn_id = t.id
    WHERE c.chain_id = ? AND coalesce(i.operation_kind, 'message') = 'message'
    ORDER BY t.rowid DESC LIMIT 1
  `).get(chain)
  const privacy = workerMemoryPrivacyRevision(db)
  const envDesktop = latestMessageInput ? latestMessageInput.desktop === 1 : input.desktop
  const envAllowDesktop = latestMessageInput ? latestMessageInput.allow_desktop === 1 : input.allowDesktop
  const envAllowWorkbench = latestMessageInput ? latestMessageInput.allow_workbench_tools === 1 : input.allowWorkbenchTools
  const environmentDigest = workerEnvironmentDigest([cache.policyFingerprint(), trusted, directoryIdentity(cwd), cache.systemPromptAppend, envDesktop, envAllowDesktop, envAllowWorkbench])
  const projectIdentity = project && projectExecution ? workerEnvironmentDigest([
    directoryIdentity(cwd), projectExecution.repository(cwd), projectExecution.roots.map(directoryIdentity),
  ]) : null
  const currentMcp = options.mcpSignature ?? formatMcpCapabilitySignature({ v: 2, connectors: {}, serverNames: {} })
  const inputDigest = workerEnvironmentDigest(['compact', task.userMessageId, originSequence(db, task), compactInstructions])
  const now = Date.now()
  const maxAttempt = Number(db.prepare('SELECT coalesce(max(attempt_no), 0) AS n FROM session_deliveries WHERE turn_id = ? AND generation = ?')
    .get(task.id, task.generation)?.n ?? 0)
  const deliveryAttempt = Math.max(attempt, maxAttempt + 1)
  const claim = await cache.withChainDirLock(chain,
    () => cache.prepareChainDir(chain, task.id, environment.ensureDirectory, () => {
      signal.throwIfAborted()
      return claimCompactWorkerBinding(db, task, deliveryAttempt, () => ({
        ...identity, backend, cwd, reportScope, profile: project ? 'project' : 'scoped',
        project: projectIdentity, mcp: currentMcp, digest: environmentDigest,
      }), (binding, env) => {
        if (hasExternalForget(db, binding.committed_privacy_revision ?? 0, binding.home_scope, exposedWorkerMemoryRevision(db, binding.home_scope))) return 'worker_privacy_changed'
        if (!identity.reusable || binding.account_id !== env.account || binding.credential_fingerprint !== env.credential) return 'worker_account_changed'
        if (binding.storage_backend !== env.backend || binding.tool_profile !== env.profile) return 'worker_profile_changed'
        if (binding.cwd !== env.cwd || binding.project_identity !== env.project) return 'worker_directory_changed'
        if (mcpAuthorizationTightened(binding.mcp_signature, env.mcp) || binding.environment_digest !== env.digest) return 'worker_permissions_changed'
        if (binding.status !== 'ready' || !binding.agy_session_id || !binding.negotiated_model) return 'worker_session_unconfirmed'
        if (!env.reportScope || binding.report_scope === env.reportScope || binding.report_scope === '') return 'worker_report_scope_invalid'
        if (binding.last_model_call_ms === null || binding.last_model_call_ms > now || now - binding.last_model_call_ms > cache.limits.idleMs) return 'worker_idle_timeout'
        if (unavailableUploads) return 'worker_attachment_scope_changed'
        if (!routing.canResume(binding.negotiated_model, binding.thought_level ?? '')) return 'worker_model_changed'
        return undefined
      }, inputDigest)
    }))
  if (claim.status === 'incompatible' && backend === 'local') {
    await cache.local.purge(claim.invalidated)
  }
  if (claim.status !== 'claimed') {
    return { kind: 'cold' as const, reason: claim.status === 'incompatible' ? claim.reason : claim.status }
  }
  const { lease, previous, env } = claim
  const exposedRevision = exposedWorkerMemoryRevision(db, lease.homeScope)
  const externalForget = () => hasExternalForget(db, privacy, lease.homeScope, exposedRevision)
  const candidate = previous.agy_session_id!
  const model = previous.negotiated_model!
  const thought = previous.thought_level ?? ''
  const compactLocale = readBindingLocale(db, 'worker:' + chain, previous.home_scope)?.initial ?? readUserLocale(db)
  const systemPromptAppend = cache.systemPromptAppend
    ? formatWorkbenchSystemPrompt(cache.systemPromptAppend, compactLocale)
    : undefined
  const activation = workerActivationSchema.parse({
    format: 1, role: 'worker', mode: env.profile, homeScope: lease.homeScope, chainId: lease.chainId,
    fence: lease.fence, epoch: task.runEpoch,
    ...(previous.last_run_epoch && { expectedEpoch: previous.last_run_epoch }),
    account: env.account, credential: env.credential,
    sessionId: candidate, preserveSnapshot: Boolean(candidate), cwd, reportScope, mcpServers: [], systemPromptAppend,
  })
  const privacySignal = new AbortController()
  const unwatch = cache.watchResume(lease.homeScope, () => { privacySignal.abort() })
  const executionSignal = AbortSignal.any([signal, privacySignal.signal])
  let retrySetup = false
  let drained = true
  let cached = false
  let measuredContextTokens: number | undefined
  let setupColdReason: string | undefined
  const continuation: WorkerContinuation = {
    activation,
    expected: { model, thought, providerVersion: previous.provider_version, route: routing.resumeRoute(model, thought) },
    async verifyIdentity() {
      const current = await cache.identity(backend)
      return current.account === env.account && current.credential === env.credential
    },
    async blocks(kind) {
      if (kind !== 'delta') throw new Error('worker_compact_requires_resume')
      const current = await cache.identity(backend)
      if (current.account !== env.account || current.credential !== env.credential
        || externalForget()) {
        setupColdReason = 'worker_account_changed'
        throw new Error('worker_identity_changed')
      }
      if (options.currentMcpSignature) {
        const liveMcp = await options.currentMcpSignature()
        if (liveMcp && mcpAuthorizationTightened(previous.mcp_signature, liveMcp)) {
          setupColdReason = 'worker_permissions_changed'
          throw new Error('worker_permissions_changed')
        }
      }
      return [{ type: 'text', text: '/compact ' + compactInstructions }]
    },
    onPrepared() {
      if (!workerFenceLive(db, lease)) throw new Error('worker_session_fence_lost')
    },
    beforePrompt(setup) {
      executionSignal.throwIfAborted()
      if (externalForget()) throw new Error('worker_privacy_changed')
      if (!startWorkerDelivery(db, lease, setup)) throw new Error('worker_delivery_fence_lost')
      drained = false
    },
    onQuiescent(result) {
      unwatch()
      drained = result.drained
      retrySetup = Boolean(!result.nonRetryable && !result.sent && result.drained && !signal.aborted)
      if (!result.sent && result.drained && result.cached !== false && !externalForget()) {
        restoreUnsentWorkerBinding(db, lease, previous)
        return
      }
      if (!result.cached || !result.drained || !result.setup || !identity.reusable || externalForget()) return
      cached = true
      const modelCallMs = result.modelCallMs ?? previous.last_model_call_ms ?? Date.now()
      const physical = result.usage?.calls.filter(({ rowid, inputTotal, output }) => rowid !== null && inputTotal !== null && output !== null).at(-1)
      const measured = result.contextTokens ?? (physical ? physical.inputTotal! + physical.output! : undefined)
      measuredContextTokens = measured !== undefined && Number.isSafeInteger(measured) ? measured : undefined
      const persistedTokens = measuredContextTokens ?? previous.estimated_context_tokens ?? 0
      recordWorkerQuiescence(db, lease, { ...result.setup, modelCallMs, contextTokens: persistedTokens })
    },
  }
  return {
    kind: 'hot' as const,
    continuation,
    signal: executionSignal,
    unwatch,
    previousMcpSignature: previous.mcp_signature,
    outcome: () => ({ drained, cached, measuredContextTokens, coldReason: setupColdReason, privacyChanged: externalForget(), retrySetup: retrySetup ? lease : undefined }),
  }
}
