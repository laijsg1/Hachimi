import { z } from 'zod'

export const ambientChannel = z.enum(['AMBIENT_TRIAGE', 'AMBIENT_EXTRACT', 'AMBIENT_SURPRISE'])

export function readAmbientPrompt(text: string) {
  const newline = text.indexOf('\n')
  if (newline < 0) return
  const channel = ambientChannel.safeParse(text.slice(0, newline).split(' ')[0])
  if (!channel.success) return
  const input = text.slice(newline + 1)
  const current = channel.data === 'AMBIENT_SURPRISE'
    ? z.object({ newPublicSnapshot: z.object({ text: z.string() }) }).parse(JSON.parse(input)).newPublicSnapshot.text : input
  return { channel: channel.data, input, current }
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
