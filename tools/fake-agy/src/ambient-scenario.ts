import { z } from 'zod'

export const ambientChannel = z.enum(['AMBIENT_TRIAGE', 'AMBIENT_EXTRACT', 'AMBIENT_SURPRISE'])

const surpriseInputSchema = z.looseObject({
  newPublicSnapshot: z.object({ text: z.string() }),
  firstPollCheck: z.boolean().optional(),
  priorAlerts: z.array(z.strictObject({
    date: z.string(),
    summary: z.string(),
    userFollowedUp: z.boolean(),
  })).max(3).optional(),
})

export function readAmbientPrompt(text: string) {
  const newline = text.indexOf('\n')
  if (newline < 0) return
  const channel = ambientChannel.safeParse(text.slice(0, newline).split(' ')[0])
  if (!channel.success) return
  const input = text.slice(newline + 1)
  if (channel.data !== 'AMBIENT_SURPRISE') return { channel: channel.data, input, current: input }
  const parsed = surpriseInputSchema.parse(JSON.parse(input))
  return {
    channel: channel.data,
    input,
    current: parsed.newPublicSnapshot.text,
    ...(parsed.firstPollCheck !== undefined && { firstPollCheck: parsed.firstPollCheck }),
    ...(parsed.priorAlerts !== undefined && { priorAlerts: parsed.priorAlerts }),
  }
}

export const ambientReplyStep = z.strictObject({
  type: z.literal('ambient_reply'),
  reply: z.unknown(),
  contains: z.array(z.string()).default([]),
  excludes: z.array(z.string()).default([]),
})

export function ambientReply(prompt: ReturnType<typeof readAmbientPrompt>, step: z.infer<typeof ambientReplyStep>) {
  if (!prompt || step.contains.some((value) => !prompt.input.includes(value))
    || step.excludes.some((value) => prompt.input.includes(value))) throw new Error('Unexpected ambient prompt')
  return typeof step.reply === 'string' ? step.reply : JSON.stringify(step.reply)
}
