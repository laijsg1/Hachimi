import type { ZodType } from 'zod'
import { parseModelJson } from '../acp/model-json.ts'
import type { ModelTierChannel } from '../acp/model-tier-channel.ts'

export type AmbientInference = Pick<ModelTierChannel, 'infer'>

export async function inferAmbient<T>(channel: AmbientInference | undefined, tier: 'hydrogen' | 'neon', instructions: string,
  input: unknown, schema: ZodType<T>, signal: AbortSignal,
): Promise<T> {
  const reply = await channel?.infer(tier, instructions + '\n' + JSON.stringify(input), signal, 'background')
  signal.throwIfAborted()
  if (reply === undefined) throw new Error('ambient_model_unavailable')
  return schema.parse(parseModelJson(reply))
}
