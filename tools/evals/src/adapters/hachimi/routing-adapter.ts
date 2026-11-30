import { resolveModelRoutingContext } from '@hachimi/server/evals'
import type { ClassifyCase, ClassificationResult, DispatchCase } from '../../contracts/targets.ts'
import type { AgyRuntime } from './agy-runtime.ts'
import { runRouter } from './router-adapter.ts'
export { bandit } from './bandit.ts'

export async function classify(runtime: AgyRuntime, sample: ClassifyCase): Promise<ClassificationResult> {
  const request: DispatchCase = {
    ...sample, suite: 'router-dispatch', input: { text: sample.input.text, contrast: 'model-routing', readThread: false },
    gold: { allowed: ['dispatch', 'reply', 'open_thread', 'clarify'] },
  }
  const start = performance.now()
  const { result, input, attempts } = await runRouter(runtime, request, sample.input.route, false)
  const route = input && await resolveModelRoutingContext(runtime.router.channel, input.routing, {
    instruction: input.instruction, multimodal: false, desktop: false, browserEnabled: false,
  })
  return {
    path: result.path,
    classification: route ? { taskBucket: route.taskBucket, complexity: route.complexityScore >= 0.65 ? 'high' : route.complexityScore >= 0.35 ? 'medium' : 'low' } : null,
    routingMs: attempts.length ? attempts.reduce((ms, row) => ms + (row.sessionSetupMs ?? 0) + (row.promptMs ?? 0), 0) : performance.now() - start,
  }
}
