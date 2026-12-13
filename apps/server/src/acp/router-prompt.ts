import { addAbortListener } from 'node:events'
import { observePrompt } from './prompt-observer.ts'
import type { PromptObserver } from './prompt-observer.ts'
import type { ActiveRound, RouterSetup } from './router-round-types.ts'
import type { RouterProcess } from './router-transport.ts'

export async function runRouterPrompt(proc: RouterProcess, round: ActiveRound, setup: RouterSetup,
  observer: PromptObserver | undefined, cancelMs: number, stop: (proc: RouterProcess) => Promise<void>) {
  const { signal, blocks } = round
  const session = round.session!
  const started = observer ? performance.now() : 0
  const continuation = round.mode === 'coord' ? round.continuation : undefined
  const previousTokens = proc.coordContextTokens
  const { run: prompt } = proc.usage.prompt(proc.client, session, blocks, {
    context: round.usage,
    homeScope: continuation?.scope.homeScope,
    onCaptured(capture) {
      if (capture.outcome === 'completed' && proc.coordContextTokens === previousTokens) {
        const physical = capture.calls.at(-1)
        if (physical && physical.rowid !== null && physical.inputTotal !== null && physical.output !== null) {
          proc.coordContextTokens = physical.inputTotal + physical.output
        }
      }
      continuation?.captured(capture)
    },
    beforePrompt() {
      signal.throwIfAborted()
      proc.death.signal.throwIfAborted()
      round.beforePrompt?.()
      continuation?.beforePrompt(setup)
      round.sent = true
    },
    version: proc.version, model: setup.model, signal,
  })
  if (observer) void prompt.then((result) => {
    observePrompt(observer, { kind: 'prompt', invocationId: round.invocationId, usage: Reflect.get(result, 'usage'), elapsedMs: performance.now() - started })
  }, () => undefined)
  const interrupted = Promise.withResolvers<undefined>()
  const boundary = AbortSignal.any([signal, proc.death.signal])
  const listen = addAbortListener(boundary, () => interrupted.resolve(undefined))
  try {
    if (boundary.aborted) interrupted.resolve(undefined)
    const result = await Promise.race([prompt, interrupted.promise])
    if (result) { round.terminal = true; round.cancelledReply = result.stopReason === 'cancelled' }
    if (result && !round.failed && !boundary.aborted) {
      if (result.stopReason === 'end_turn') return 'completed'
      if (result.stopReason === 'cancelled') return 'cancelled'
      round.onDiagnostic?.({
        code: 'acp_protocol_error',
        detail: 'stop_reason:' + String(result.stopReason),
        tier: round.tier ?? 'neon',
        resolvedModel: round.resolvedModel,
        resolvedTier: round.resolvedTier,
        resolvedThoughtLevel: round.resolvedThoughtLevel,
        executorStatus: 'failed',
      })
      return 'failed'
    }
    if (!proc.death.signal.aborted && !round.failed) {
      void proc.client.cancel(session).catch(() => undefined)
      const grace = Promise.withResolvers<undefined>()
      const timer = setTimeout(() => grace.resolve(undefined), cancelMs).unref()
      const settled = await Promise.race([prompt.catch(() => undefined), grace.promise]).finally(() => clearTimeout(timer))
      if (settled?.stopReason) { round.terminal = true; round.cancelledReply = settled.stopReason === 'cancelled' }
      else await stop(proc)
    } else await stop(proc)
    return 'cancelled'
  } finally {
    listen[Symbol.dispose]()
  }
}
