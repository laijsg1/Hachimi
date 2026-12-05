import type { ModelUsageSink } from '../model-usage-types.ts'
import { processPromptUsage } from './prompt-usage.ts'
import { addAbortListener } from 'node:events'
import { antigravityUpdateFilter } from './antigravity-filter.ts'
import { connectAcpClient } from './acp-client.ts'
import { launchManagedAcpProcess } from './process-launcher.ts'
import type { LaunchOptions } from './process-launcher.ts'
import { observePrompt } from './prompt-observer.ts'
import type { PromptObserver } from './prompt-observer.ts'
import type { AgentTurn } from './agent-executor.ts'

export type Worker = {
  client: ReturnType<typeof connectAcpClient>
  process: Awaited<ReturnType<typeof launchManagedAcpProcess>>
  usage: ReturnType<typeof processPromptUsage>
  sessionModes: Map<string, { confirmed?: string; invalid: boolean }>
  sessions: Map<string, { id: string; model: string | null }>
  active: Map<string, {
    turn: AgentTurn; filter: ReturnType<typeof antigravityUpdateFilter>; signal: AbortSignal; invalidMode: AbortController; contextTokens?: number
  }>
  generation: number
  version: string | null
  exited: boolean
  detached?: boolean
  retiring: Set<string>
  users: Set<AgentTurn>
  stopping?: Promise<void>
}

export async function startWorker(options: LaunchOptions, {
  register, unregister, observer, usageSink, nextGeneration, workers, closing, clear,
}: {
  register: (path: string) => void; unregister: (path: string) => void
  observer?: PromptObserver; usageSink?: ModelUsageSink; nextGeneration: () => number
  workers: Set<Worker>; closing: () => boolean; clear?: () => void
}) {
  try {
    const process = await launchManagedAcpProcess(options, register, unregister)
    const active: Worker['active'] = new Map()
    const sessionModes: Worker['sessionModes'] = new Map()
    const client = connectAcpClient(process, {
      onWireUsage: observer && ((sessionId, wire, decoded) => {
        const state = active.get(sessionId)
        if (state) observePrompt(observer, { kind: 'usage', invocationId: state.turn.invocationId, wire, decoded })
      }),
      onMode(sessionId, mode) {
        const lock = sessionModes.get(sessionId)
        if (!lock || lock.invalid) return
        const allowed = lock.confirmed === undefined
          ? mode === 'accept-edits' || (mode === 'auto' && options.preferredMode === 'auto')
          : mode === lock.confirmed
        if (allowed) return
        lock.invalid = true
        const state = active.get(sessionId)
        void Promise.resolve(state?.turn.onDisconnected?.()).catch(() => undefined)
        state?.invalidMode.abort()
      },
      filterUpdate(sessionId, update) {
        const state = active.get(sessionId)
        return state && !state.signal.aborted ? state.filter(update) : update
      },
      onUpdate: (update) => {
        const state = active.get(update.sessionId)
        if (state && observer && 'toolCallId' in update) {
          observePrompt(observer, { kind: 'tool', invocationId: state.turn.invocationId, id: update.toolCallId })
        }
        if (state && update.type === 'usage_update') {
          const { used, size } = update.usage
          if (used && size && used <= size) state.contextTokens = used
        }
        if (state?.signal.aborted) return state.turn.onDrainingUpdate?.(update)
        return state?.turn.onUpdate(update)
      },
      async onPermission(request, signal) {
        const state = active.get(request.sessionId)
        if (!state || state.signal.aborted) return { outcome: 'cancelled' }
        return state.turn.onPermission(request, AbortSignal.any([signal, state.signal]))
      },
    })
    const generation = nextGeneration()
    const worker: Worker = {
      client, process, active, sessionModes, sessions: new Map(), exited: false, generation, version: null,
      retiring: new Set(), users: new Set(),
      usage: processPromptUsage(process, generation, usageSink),
    }
    workers.add(worker)
    const onClose = () => {
      worker.exited = true
      for (const turn of worker.users) void Promise.resolve(turn.onDisconnected?.()).catch(() => undefined)
      client.close()
      void worker.usage.drain().then(() => workers.delete(worker))
      clear?.()
    }
    void process.closed.then(onClose, onClose)
    try {
      if (closing()) throw new Error('网关正在退出')
      const deadline = AbortSignal.timeout(10000)
      const abort = addAbortListener(deadline, () => { void process.stop().catch(() => undefined) })
      try {
        const result = await client.initialize()
        worker.version = result.agentInfo?.version ?? null
      } finally {
        abort[Symbol.dispose]()
      }
      return worker
    } catch (error) {
      await process.stop()
      throw error
    }
  } catch (error) {
    clear?.()
    throw error
  }
}
