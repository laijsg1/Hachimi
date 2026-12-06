import { z } from 'zod'

export const voiceProviderModeSchema = z.enum(['auto', 'broker', 'openai', 'gemini'])
export const voiceUpstreamProviderSchema = z.enum(['openai', 'gemini'])
export const voiceStreamErrorCodeSchema = z.enum([
  'permission', 'no-speech', 'aborted', 'network', 'rate-limited', 'quota-exceeded', 'auth-failed', 'unavailable',
])
export const voiceSampleRateSchema = z.union([z.literal(24000), z.literal(16000)])

const providerKeyStatusSchema = z.strictObject({
  configured: z.boolean(),
  last4: z.string().length(4).nullable(),
})

export const voiceConfigResponseSchema = z.strictObject({
  provider: voiceProviderModeSchema,
  preferredProvider: voiceUpstreamProviderSchema,
  openai: providerKeyStatusSchema,
  gemini: providerKeyStatusSchema,
  broker: z.strictObject({
    configured: z.boolean(),
    issuer: z.string().nullable(),
  }),
  effective: z.strictObject({
    mode: z.enum(['ai_stream', 'unavailable']),
    source: z.enum(['custom_openai', 'custom_gemini', 'broker', 'none']),
    provider: z.enum(['openai', 'gemini', 'none']),
  }),
  canManage: z.boolean(),
})

const voiceApiKeySchema = z.string().trim().pipe(
  z.string().min(4).max(512).regex(/^[\x21-\x7e]+$/u),
)

export const voiceConfigPatchSchema = z.strictObject({
  provider: voiceProviderModeSchema.optional(),
  preferredProvider: voiceUpstreamProviderSchema.optional(),
  openaiApiKey: voiceApiKeySchema.optional(),
  geminiApiKey: voiceApiKeySchema.optional(),
}).refine((patch) => Object.keys(patch).length > 0)

export const voiceClientFrameSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('start'), sampleRate: voiceSampleRateSchema.default(24000) }),
  z.strictObject({ type: z.literal('stop') }),
  z.strictObject({ type: z.literal('cancel') }),
])

export const voiceServerFrameSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('ready'),
    sessionId: z.string().min(1),
    provider: voiceUpstreamProviderSchema,
    source: z.enum(['custom', 'broker']),
    sampleRate: voiceSampleRateSchema,
  }),
  z.strictObject({
    type: z.literal('interim'),
    segmentId: z.string().min(1),
    text: z.string(),
  }),
  z.strictObject({
    type: z.literal('final'),
    segmentId: z.string().min(1),
    text: z.string(),
  }),
  z.strictObject({ type: z.literal('done') }),
  z.strictObject({
    type: z.literal('error'),
    code: voiceStreamErrorCodeSchema,
  }),
])

export type VoiceProviderMode = z.infer<typeof voiceProviderModeSchema>
export type VoiceUpstreamProvider = z.infer<typeof voiceUpstreamProviderSchema>
export type VoiceStreamErrorCode = z.infer<typeof voiceStreamErrorCodeSchema>
export type VoiceSampleRate = z.infer<typeof voiceSampleRateSchema>
export type VoiceConfigResponse = z.infer<typeof voiceConfigResponseSchema>
export type VoiceConfigPatch = z.infer<typeof voiceConfigPatchSchema>
export type VoiceClientFrame = z.infer<typeof voiceClientFrameSchema>
export type VoiceServerFrame = z.infer<typeof voiceServerFrameSchema>
