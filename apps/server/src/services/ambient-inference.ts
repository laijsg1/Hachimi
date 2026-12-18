import type { UsageContext } from '../model-usage-types.ts'
import type { ZodType } from 'zod'
import { parseModelJson } from '../acp/model-json.ts'
import type { AmbientBudget } from '../db/ambient-backfill.ts'
import type { ModelTierChannel } from '../acp/model-tier-channel.ts'

export type AmbientInference = Pick<ModelTierChannel, 'infer'>

export async function inferAmbient<T>(channel: AmbientInference | undefined, tier: 'hydrogen' | 'neon', instructions: string,
  input: unknown, schema: ZodType<T>, signal: AbortSignal, usageContext: UsageContext,
  budget?: { maximum: number; fence: () => void; reserve?: (delta: AmbientBudget) => void; usage: AmbientBudget; onUsage?: (usage: Readonly<Record<string, number>>) => void },
  options?: { beforePrompt?: () => void },
): Promise<T> {
  const prompt = instructions + '\n' + JSON.stringify(input)
  const beforePrompt = options?.beforePrompt || budget?.fence
    ? () => {
        budget?.fence()
        options?.beforePrompt?.()
      }
    : undefined
  beforePrompt?.()
  budget?.reserve?.({ ...budget.usage, inputBytes: Buffer.byteLength(prompt), outputBytes: budget.maximum })
  let usage: Readonly<Record<string, number>> | undefined
  const inferOptions = budget
    ? { beforePrompt, maxOutputBytes: budget.maximum, onUsage: (reported: Readonly<Record<string, number>>) => { usage = { ...usage, ...reported } } }
    : beforePrompt ? { beforePrompt } : undefined
  const reply = await channel?.infer(tier, prompt, signal, usageContext, 'background', inferOptions)
    .finally(() => { if (usage) budget?.onUsage?.(usage) })
  signal.throwIfAborted()
  if (reply === undefined) throw new Error('ambient_model_unavailable')
  if (budget && Buffer.byteLength(reply) > budget.maximum) throw new Error('ambient_model_output_limit')
  return schema.parse(parseModelJson(reply))
}
