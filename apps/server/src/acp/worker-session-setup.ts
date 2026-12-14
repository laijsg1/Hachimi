import type { AgentTurn, WorkerSetup } from './agent-executor.ts'
import { observePrompt } from './prompt-observer.ts'
import type { PromptObserver } from './prompt-observer.ts'
import type { Worker } from './worker-process.ts'

export const workerModelUnreportedError = 'worker_model_unreported'

export class WorkerModelUnreportedError extends Error {
  readonly code = workerModelUnreportedError
  readonly retryable: boolean
  private readonly onRetry?: () => void

  constructor(retryable = true, onRetry?: () => void) {
    super(workerModelUnreportedError)
    this.name = 'WorkerModelUnreportedError'
    this.retryable = retryable
    this.onRetry = onRetry
  }

  consumeRetry() {
    this.onRetry?.()
  }
}

export function isWorkerModelUnreportedError(error: unknown): error is WorkerModelUnreportedError {
  return error instanceof WorkerModelUnreportedError
    || (error instanceof Error && error.message === workerModelUnreportedError)
}

export async function setupWorkerSession(worker: Worker, turn: AgentTurn, options: {
  preferredMode?: 'accept-edits' | 'auto'; onSession: (id: string) => void; onSessionAbandoned?: (id: string) => void
  cwd: string; defaultModel?: string; systemPromptAppend?: string; fake: boolean; observer?: PromptObserver; signal?: AbortSignal
}) {
  const { client, generation, version } = worker
  const { observer } = options
  const signal = options.signal ?? turn.signal
  const systemPromptAppend = turn.continuation?.activation.systemPromptAppend ?? turn.systemPromptAppend ?? options.systemPromptAppend
  const setupStarted = observer ? performance.now() : 0
  const candidate = turn.continuation?.activation.sessionId
  const expected = turn.continuation?.expected
  if (candidate && (!expected || expected.providerVersion !== version)) throw new Error('worker_resume_provider_changed')
  const mode: { confirmed?: string; invalid: boolean } = { invalid: false }
  let openedSessionId: string | undefined
  const config = {
    ...turn.config, model: candidate ? expected?.model : turn.config?.model ?? options.defaultModel,
    thoughtLevel: candidate ? expected?.thought : turn.config?.thoughtLevel,
    routeModel: candidate ? expected?.route : turn.routeModel,
    providerVersion: version, systemPromptAppend, preferredMode: options.preferredMode,
    onSession(sessionId: string) {
      openedSessionId = sessionId
      options.onSession(sessionId)
      worker.sessionModes.set(sessionId, mode)
      if (observer) observePrompt(observer, { kind: 'session', invocationId: turn.invocationId, mode: 'worker', sessionId, processGeneration: generation, providerVersion: version, path: candidate ? 'resume' : 'new' })
    },
    onModeConfirmed(modeId: string) { mode.confirmed = modeId },
    mcpServers: turn.mcpServers, signal, requireMode: options.fake ? undefined : true,
  }
  const cwd = turn.cwd ?? options.cwd
  try {
    const negotiated = candidate ? await client.resumeSession(candidate, cwd, config) : await client.newSession(cwd, config)
    const { initial, model, thoughtLevel, modelConfig, thoughtLevelConfig, multimodal, desktop, sessionId } = negotiated
    const offer = { model, thoughtLevel, modelConfig, thoughtLevelConfig, multimodal, desktop }
    signal.throwIfAborted()
    if (!candidate && !options.fake && !config.routeModel && !config.model
      && !initial.model && (!initial.modelConfig || initial.modelConfig.options.length === 0)) {
      throw new WorkerModelUnreportedError()
    }
    if (observer) observePrompt(observer, {
      kind: 'negotiated', invocationId: turn.invocationId, mode: 'worker', sessionId, processGeneration: generation, providerVersion: version,
      offer, setupMs: performance.now() - setupStarted,
      ...(mode.confirmed !== undefined && { confirmedMode: mode.confirmed }),
    })
    const setup: WorkerSetup = {
      path: candidate ? 'resume' : 'new', sessionId, providerVersion: version, model, thought: thoughtLevel,
      ...(mode.confirmed !== undefined && { mode: mode.confirmed }),
      processId: worker.usage.processId, processGeneration: generation,
    }
    turn.continuation?.onPrepared(setup)
    return { setup, negotiated: { ...offer, providerVersion: version }, initial }
  } catch (error) {
    if (openedSessionId) {
      if (worker.sessions?.get(turn.sessionId)?.id !== openedSessionId) {
        worker.sessionModes.delete(openedSessionId)
      }
      options.onSessionAbandoned?.(openedSessionId)
    }
    throw error
  }
}
