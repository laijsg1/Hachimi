import { executeTransientHeartbeatPrompt, heartbeatEvaluatorPrompt, shouldNotify } from '@hachimi/server/evals'
import type { AgentExecutor } from '@hachimi/server/evals'
import { isProviderEnvironmentStatus } from '../../core/failures.ts'
import type { HeartbeatCase, HeartbeatResult } from '../../contracts/targets.ts'

const validJsonBoolean = /^[\t\r\n ]*\{[\t\r\n ]*"should_notify"[\t\r\n ]*:[\t\r\n ]*(?:true|false)[\t\r\n ]*\}[\t\r\n ]*$/u

export async function evaluateHeartbeat(executor: AgentExecutor, sample: HeartbeatCase): Promise<HeartbeatResult> {
  const signal = AbortSignal.timeout(90_000)
  const prompt = heartbeatEvaluatorPrompt + JSON.stringify({
    tasks: sample.input.tasks,
    result: sample.input.result.slice(0, 8192),
  })
  const response = await executeTransientHeartbeatPrompt(executor, sample.caseId, prompt, signal, 'heartbeat_evaluate')
  if (!('text' in response)) {
    const failureKind = signal.aborted ? 'timeout'
      : isProviderEnvironmentStatus(response.status) ? 'environment' : 'product_error'
    return { notify: false, rawValid: false, rawOutput: null, failureKind }
  }
  const rawValid = validJsonBoolean.test(response.text)
  return {
    notify: shouldNotify(response.text),
    rawValid, rawOutput: response.text, ...(!rawValid && { failureKind: 'invalid_output' }),
  }
}
