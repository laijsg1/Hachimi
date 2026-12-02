import type { RouterCoordConnection } from '../services/router-coord-server.ts'
import type { RouterCacheScope } from './router-cache-scope.ts'
import type { SessionOffer } from './session-config.ts'
import { connectAcpClient } from './acp-client.ts'
import { processPromptUsage } from './prompt-usage.ts'
import { observePrompt } from './prompt-observer.ts'
import { routerRoundWire } from './router-round-wire.ts'
import { assertRouterCwd, routerToolName } from './scoped-router.ts'
import type { ActiveRound, RouterBoundary, RouterContinuation, RouterExecutorOptions, RouterRound, RouterTransport } from './router-acp-executor.ts'

export type RouterProcess = {
  transport: RouterTransport
  generation: number
  mode: RouterRound['mode']
  version: string | null
  client: ReturnType<typeof connectAcpClient>
  sessions: Set<string>
  death: AbortController
  usage: ReturnType<typeof processPromptUsage>
  finalize?: Promise<void>
  permissionSettled?: Promise<void>
  retain?: string
  stopped?: boolean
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
  reserve: (evict: () => void, options?: { role?: 'coord' | 'micro' }) => (() => void) | undefined
  openConnection?: (sessionId: string, disconnected: () => void) => RouterCoordConnection
  generation: number
  current: () => ActiveRound | undefined
  process: () => RouterProcess | undefined
  attached: (proc: RouterProcess) => void
  exited: (proc: RouterProcess) => void
  stop: (proc: RouterProcess) => Promise<void>
  failRound: (reason?: string) => void
}, opening: ActiveRound) {
  const { boundary, options, systemPromptAppend } = state
  const { signal } = opening
  let proc!: RouterProcess
  const coordConnection = opening.mode === 'coord' && opening.turnLease && state.openConnection
    ? state.openConnection(opening.continuation?.scope.routerId ?? opening.usage.productSessionId ?? 'coord', () => {
      if (proc && state.process() === proc && !proc.stop) {
        state.failRound()
        void state.stop(proc).catch(() => undefined)
      }
    })
    : undefined
  const mount = opening.mode === 'coord' ? (opening.turnLease ? coordConnection?.server : opening.coordination) : undefined
  const activation = opening.mode === 'coord' && opening.continuation && mount
    ? { ...opening.continuation.scope, mount } : undefined
  const owner = () => state.current()
  const release = state.reserve(() => {
    const current = state.process()
    if (!state.current() && current) void state.stop(current).catch(() => undefined)
  }, { role: opening.mode === 'coord' ? 'coord' : 'micro' })
  if (!release) {
    coordConnection?.revoke()
    throw new Error('router_memory_unavailable')
  }
  let transport: RouterTransport
  try {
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
    state.failRound()
    void state.stop(proc).catch(() => undefined)
  }
  const sessions = new Set<string>()
  const { input, output, prompting, denied, settle } = routerRoundWire({
    cwd: boundary.cwd, port: boundary.port, systemPromptAppend: systemPromptAppend,
    observer: options.observePrompt, sessions, round: owner, activation,
    deny: (settled) => {
      proc.permissionSettled = settled
      try { state.failRound('router_permission_forbidden') }
      finally { fail() }
    },
  })
  const client = connectAcpClient({ stdin: input, stdout: output }, {
    onWireUsage: options.observePrompt && ((sessionId, wire, decoded) => {
      if (state.process() === proc && owner()?.session === sessionId) observePrompt(options.observePrompt, { kind: 'usage', wire, decoded })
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
      if (state.process() === proc && (!activation || prompting()) && round?.mode === 'coord' && !round.compact
        && round.session === request.sessionId && !round.failed && !round.signal.aborted && !denied()
        && option && typeof request.toolCall.name === 'string' && routerToolName.test(request.toolCall.name)) {
        return { outcome: 'selected', optionId: option.optionId }
      }
      return { outcome: 'cancelled' }
    },
  })
  const generation = state.generation
  proc = { client, transport, sessions, death, generation, version: null, mode: opening.mode,
    coordConnection, usage: processPromptUsage(transport, generation, options.usageSink) }
  state.attached(proc)
  output.on('error', (error: Error) => {
    if (state.process() !== proc) return
    const reason = /^router_[a-z_]+$/u.test(error.message) ? error.message : 'router_wire_invalid'
    try { state.failRound(reason) }
    finally { fail() }
  })
  for (const stream of [input, transport.stdin, transport.stdout]) stream.on('error', fail)
  input.pipe(transport.stdin, { end: false })
  transport.stdout.pipe(output)
  const exited = () => {
    if (state.process() === proc && !proc.stop) owner()?.onDisconnected?.()
    settle()
    death.abort()
    proc.coordConnection?.revoke()
    client.close()
    input.destroy()
    output.destroy()
    proc.finalize ??= proc.usage.drain().then(async () => {
      try {
        if (transport.seal) proc.stored = await transport.seal(proc.stop && transport.drained?.() !== false ? proc.retain : undefined)
      } finally { await boundary.cleanup() }
      await transport.disconnected
    }).finally(release)
    state.exited(proc)
    return proc.finalize
  }
  void transport.closed.then(exited, exited).catch(() => undefined)
  if (signal.aborted) signal.throwIfAborted()
  const initialized = await client.initialize(AbortSignal.any([signal, death.signal, AbortSignal.timeout(10_000)]))
  proc.version = initialized.agentInfo?.version ?? null
  return proc
}
