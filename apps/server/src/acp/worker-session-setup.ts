import type { AgentTurn, WorkerSetup } from './agent-executor.ts'
import { observePrompt } from './prompt-observer.ts'
import type { PromptObserver } from './prompt-observer.ts'
import type { Worker } from './worker-process.ts'

export async function setupWorkerSession(worker: Worker, turn: AgentTurn, options: {
  cwd: string; defaultModel?: string; systemPromptAppend?: string; fake: boolean; observer?: PromptObserver
}) {
  const { client, generation, version } = worker
  const { observer, systemPromptAppend } = options
  const setupStarted = observer ? performance.now() : 0
  const candidate = turn.continuation?.activation.sessionId
  const expected = turn.continuation?.expected
  if (candidate && (!expected || expected.providerVersion !== version)) throw new Error('worker_resume_provider_changed')
  const config = {
    ...turn.config, model: candidate ? expected?.model : turn.config?.model ?? options.defaultModel,
    thoughtLevel: candidate ? expected?.thought : turn.config?.thoughtLevel,
    routeModel: candidate ? expected?.route : turn.routeModel,
    providerVersion: version, systemPromptAppend,
    onSession: observer && ((sessionId: string) => observePrompt(observer, { kind: 'session', invocationId: turn.invocationId, sessionId, processGeneration: generation, providerVersion: version })),
    mcpServers: turn.mcpServers, signal: turn.signal, requireMode: options.fake ? undefined : true,
  }
  const cwd = turn.cwd ?? options.cwd
  const negotiated = candidate ? await client.resumeSession(candidate, cwd, config) : await client.newSession(cwd, config)
  const { initial, model, thoughtLevel, modelConfig, thoughtLevelConfig, multimodal, desktop, sessionId } = negotiated
  const offer = { model, thoughtLevel, modelConfig, thoughtLevelConfig, multimodal, desktop }
  turn.signal.throwIfAborted()
  if (observer) observePrompt(observer, {
    kind: 'negotiated', invocationId: turn.invocationId, sessionId, processGeneration: generation, providerVersion: version,
    offer, setupMs: performance.now() - setupStarted,
  })
  const setup: WorkerSetup = {
    path: candidate ? 'resume' : 'new', sessionId, providerVersion: version, model, thought: thoughtLevel,
    processId: worker.usage.processId, processGeneration: generation,
  }
  turn.continuation?.onPrepared(setup)
  return { setup, negotiated: { ...offer, providerVersion: version }, initial }
}
