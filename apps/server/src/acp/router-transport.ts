import type { RouterCoordConnection } from '../services/router-coord-server.ts'
import type { RouterCacheScope } from './router-cache-scope.ts'
import type { SessionOffer } from './session-config.ts'
import { connectAcpClient } from './acp-client.ts'
import { processPromptUsage } from './prompt-usage.ts'
import { observePrompt } from './prompt-observer.ts'
import { routerRoundWire } from './router-round-wire.ts'
import { assertRouterCwd, isAllowedRouterCoordCall } from './scoped-router.ts'
import type { ActiveRound, RouterBoundary, RouterContinuation, RouterExecutorOptions, RouterRound, RouterTransport } from './router-acp-executor.ts'

export type RouterReservation = (() => void) & {
  update?(state: 'starting' | 'active' | 'idle' | 'retiring'): void
  hold?(held: boolean): void
  touch?(): void
  canCompact?(): boolean
}

export type RouterProcess = {
  transport: RouterTransport
  reservation?: RouterReservation
  generation: number
  mode: RouterRound['mode']
  version: string | null
  client: ReturnType<typeof connectAcpClient>
  sessions: Set<string>
  death: AbortController
  usage: ReturnType<typeof processPromptUsage>
  finalize?: Promise<void>
  permissionSettled?: Promise<void>
  retryResume?: boolean
  retain?: string
  stopped?: boolean
  storageDeadline?: AbortSignal
  stored?: boolean
  stop?: Promise<void>
  coordConnection?: RouterCoordConnection
  coordScope?: RouterCacheScope
  coordOffer?: SessionOffer & { sessionId: string; modeId: 'default' }
  coordContextTokens?: number
  coordContinuation?: RouterContinuation
  coordProductSessionId?: string
}

export async function startRouterTransport(state: {
  boundary: RouterBoundary
  options: RouterExecutorOptions
  systemPromptAppend: string
  reserve: (evict: () => void, options?: { role?: 'coord' | 'micro'; starting?: boolean; routerId?: string }) => RouterReservation | undefined
  openConnection?: (sessionId: string, disconnected: () => void) => RouterCoordConnection
  generation: number
  current: () => ActiveRound | undefined
  process: () => RouterProcess | undefined
  attached: (proc: RouterProcess) => void
  exited: (proc: RouterProcess) => void
  evict: (proc: RouterProcess) => void
  stop: (proc: RouterProcess) => Promise<void>
  failRound: (reason?: string, error?: Error) => void
}, opening: ActiveRound) {
  const { boundary, options, systemPromptAppend } = state
  const { signal } = opening
  let proc!: RouterProcess
  const coordConnection = opening.mode === 'coord' && opening.turnLease && state.openConnection
    ? state.openConnection(opening.continuation?.scope.routerId ?? opening.usage.productSessionId ?? 'coord', () => {
      if (proc && state.process() === proc && !proc.stop) {
        fail()
      }
    })
    : undefined
  const mount = opening.mode === 'coord' ? (opening.turnLease ? coordConnection?.server : opening.coordination) : undefined
  const activation = opening.mode === 'coord' && opening.continuation && mount
    ? { ...opening.continuation.scope, mount } : undefined
  const owner = () => state.current()
  const release = state.reserve(() => {
    if (proc && state.process() === proc) state.evict(proc)
  }, { starting: true, routerId: opening.mode === 'coord' ? opening.continuation?.scope.routerId ?? opening.usage.productSessionId : undefined,
    role: opening.mode === 'coord' ? 'coord' : 'micro' })
  if (!release) {
    coordConnection?.revoke()
    throw new Error('router_memory_unavailable')
  }
  let transport: RouterTransport
  try {
    opening.failurePhase = 'launch'
    assertRouterCwd(boundary.cwd)
    transport = await boundary.launch(signal, opening.mode, activation, mount)
  } catch (error) {
    try { coordConnection?.revoke() }
    finally { release() }
    throw error
  }
  const death = new AbortController()
  const fail = () => {
    if (state.process() !== proc) return
    if (!proc.stop) {
      proc.retain = undefined
      proc.coordContinuation?.storageResult?.(false)
    }
    state.failRound()
    void state.stop(proc).catch(() => undefined)
  }
  const sessions = new Set<string>()
  const { input, output, prompting, denied, settle } = routerRoundWire({
    cwd: boundary.cwd, port: boundary.port, systemPromptAppend: systemPromptAppend,
    routerHome: transport.routerHome,
    observer: options.observePrompt && ((event) => {
      if (state.process() === proc) observePrompt(options.observePrompt, event)
    }), sessions, round: owner, activation,
    deny: (settled) => {
      proc.permissionSettled = settled
      try { state.failRound('router_permission_forbidden') }
      finally { fail() }
    },
  })
  const client = connectAcpClient({ stdin: input, stdout: output }, {
    onWireUsage: options.observePrompt && ((sessionId, wire, decoded) => {
      const round = owner()
      if (state.process() === proc && round?.session === sessionId) observePrompt(options.observePrompt, { kind: 'usage', invocationId: round.invocationId, wire, decoded })
    }),
    onUpdate: (update) => {
      const round = owner()
      if (state.process() === proc && !round?.failed && !round?.signal.aborted && round?.session === update.sessionId) {
        if (update.type === 'agent_message_chunk') round.text(update.text)
        if (update.type === 'usage_update') {
          round.onUsage?.(update.usage)
          const { used, size } = update.usage
          if (used && size && Number.isSafeInteger(used) && used <= size) {
            proc.coordContextTokens = used
            if (round.mode === 'coord' && round.continuation) round.continuation.observeContext(used)
          }
        }
      }
    },
    onPermission: async (request) => {
      const round = owner()
      const option = request.options.find(({ kind }) => kind === 'allow_once')
      const toolArgs = ('args' in request.toolCall ? request.toolCall.args : undefined) ?? request.toolCall.rawInput
      if (state.process() === proc && (!activation || prompting()) && round?.mode === 'coord' && !round.compact
        && round.session === request.sessionId && !round.failed && !round.signal.aborted && !denied()
        && option && isAllowedRouterCoordCall(request.toolCall.name, toolArgs)) {
        return { outcome: 'selected', optionId: option.optionId }
      }
      return { outcome: 'cancelled' }
    },
  })
  const generation = state.generation
  proc = { client, transport, reservation: release, sessions, death, generation, version: null, mode: opening.mode,
    coordConnection, usage: processPromptUsage(transport, generation, options.usageSink) }
  state.attached(proc)
  output.on('error', (error: Error) => {
    if (state.process() !== proc) return
    const reason = /^router_[a-z_]+$/u.test(error.message) ? error.message : 'router_wire_invalid'
    try { state.failRound(reason, error.message === reason ? error : undefined) }
    finally { fail() }
  })
  for (const stream of [input, transport.stdin, transport.stdout]) stream.on('error', fail)
  input.pipe(transport.stdin, { end: false })
  transport.stdout.pipe(output)
  const exited = () => {
    if (!proc.stop) {
      proc.retain = undefined
      proc.coordContinuation?.storageResult?.(false)
      if (state.process() === proc) owner()?.onDisconnected?.()
    }
    settle()
    death.abort()
    proc.coordConnection?.revoke()
    client.close()
    input.destroy()
    output.destroy()
    proc.finalize ??= proc.usage.drain().then(async () => {
      try {
        const drained = proc.stop && transport.drained?.() !== false
        const retain = drained ? proc.retain : undefined
        const preservePrevious = Boolean(drained && proc.retryResume)
        proc.stored = transport.seal ? await transport.seal(retain, preservePrevious) : Boolean((retain || preservePrevious) && await transport.stored?.())
      } finally {
        if (proc.stop && proc.coordContinuation) {
          const cont = proc.coordContinuation
          if (proc.retain && proc.stored && cont.verifyCompact) {
            const timeout = proc.storageDeadline ?? AbortSignal.timeout(options.compactTimeoutMs ?? 30_000)
            const invalid = Promise.withResolvers<false>()
            const expire = () => invalid.resolve(false)
            if (timeout.aborted) expire()
            else timeout.addEventListener('abort', expire, { once: true })
            try {
              const valid = await Promise.race([cont.verifyCompact().catch(() => false), invalid.promise])
              if (valid !== true) {
                cont.invalidateBinding?.(typeof valid === 'string' ? valid : 'router_storage_unconfirmed')
                proc.stored = false
              }
            } finally { timeout.removeEventListener('abort', expire) }
          }
          cont.storageResult?.(Boolean(proc.retain && proc.stored))
        }
        await boundary.cleanup()
      }
      await transport.disconnected
    }).finally(release)
    state.exited(proc)
    return proc.finalize
  }
  void transport.closed.then(exited, exited).catch(() => undefined)
  signal.throwIfAborted()
  if (opening.mode === 'coord') opening.continuation?.activated?.(proc.usage.processId, proc.generation)
  opening.failurePhase = 'initialize'
  const initialized = await client.initialize(AbortSignal.any([signal, death.signal, AbortSignal.timeout(45_000)]))
  proc.version = initialized.agentInfo?.version ?? null
  return proc
}
