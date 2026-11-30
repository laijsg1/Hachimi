import { heartbeatEvaluatorPrompt, shouldNotify } from '@hachimi/server/evals'
import type { AmbientInference } from '@hachimi/server/evals'
import type { HeartbeatCase, HeartbeatResult } from '../../contracts/targets.ts'

const validJsonBoolean = /^[\t\r\n ]*\{[\t\r\n ]*"should_notify"[\t\r\n ]*:[\t\r\n ]*(?:true|false)[\t\r\n ]*\}[\t\r\n ]*$/u

export async function evaluateHeartbeat(channel: AmbientInference, sample: HeartbeatCase): Promise<HeartbeatResult> {
  const signal = AbortSignal.timeout(15_000)
  const prompt = heartbeatEvaluatorPrompt + JSON.stringify({
    tasks: sample.input.tasks,
    result: sample.input.result.slice(0, 8192),
  })
  const reply = await channel.infer('hydrogen', prompt, signal, 'foreground')
  if (reply === undefined) return { notify: false, rawValid: false }
  return {
    notify: shouldNotify(reply),
    rawValid: validJsonBoolean.test(reply),
  }
}
