import type { AmbientInference } from '@hachimi/server/evals'
import type { FailureKind, OutputMetadata } from '../../contracts/targets.ts'
import { classifyFailure, ObservedFailure } from '../../core/failures.ts'
import { lastRouterError } from './agy-runtime.ts'

// Observe the caller's deadline even when the product races the inference against
// cancellation or catches a rejected inference and returns a fallback.
export async function withObservedInference<T>(
  channel: AmbientInference, run: (observed: AmbientInference) => Promise<T>, accepts?: (reply: string) => boolean,
): Promise<T & OutputMetadata> {
  const replies: string[] = []
  let failureKind: FailureKind | undefined
  const output = () => replies.length === 1 ? replies[0] : replies.length ? [...replies] : null
  const observed: AmbientInference = { async infer(...args) {
    const signal = args[2]
    const onAbort = () => { failureKind = 'timeout' }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      const reply = await channel.infer(...args)
      if (reply !== undefined) replies.push(reply)
      if (signal.aborted) onAbort()
      else if (reply === undefined) {
        const caught = lastRouterError(channel)
        failureKind ??= caught !== undefined ? classifyFailure(caught) : 'environment'
      }
      else if (accepts && !accepts(reply)) failureKind ??= 'invalid_output'
      return reply
    } catch (error) {
      failureKind ??= signal.aborted ? 'timeout' : classifyFailure(error)
      throw error
    } finally { signal.removeEventListener('abort', onAbort) }
  } }
  try {
    const result = await run(observed)
    return { ...result, rawOutput: output(), ...(failureKind && { failureKind }) }
  } catch (error) {
    throw new ObservedFailure(failureKind ?? classifyFailure(error), output(), error)
  }
}
