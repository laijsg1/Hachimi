import { describe, expect, it } from 'vitest'
import {
  voiceClientFrameSchema, voiceConfigPatchSchema, voiceConfigResponseSchema,
  voiceProviderModeSchema, voiceServerFrameSchema, voiceStreamErrorCodeSchema,
  voiceUpstreamProviderSchema,
} from '../src/index.ts'

describe('voice protocol schemas', () => {
  it('validates provider modes, upstream providers, and error codes', () => {
    for (const mode of ['auto', 'broker', 'openai', 'gemini']) {
      expect(voiceProviderModeSchema.parse(mode)).toBe(mode)
    }
    expect(voiceProviderModeSchema.safeParse('system').success).toBe(false)
    expect(voiceProviderModeSchema.safeParse('whisper').success).toBe(false)

    for (const upstream of ['openai', 'gemini']) {
      expect(voiceUpstreamProviderSchema.parse(upstream)).toBe(upstream)
    }
    expect(voiceUpstreamProviderSchema.safeParse('system').success).toBe(false)

    for (const code of [
      'permission', 'no-speech', 'aborted', 'network',
      'rate-limited', 'quota-exceeded', 'auth-failed', 'unavailable',
    ]) {
      expect(voiceStreamErrorCodeSchema.parse(code)).toBe(code)
    }
    expect(voiceStreamErrorCodeSchema.safeParse('unknown').success).toBe(false)
  })

  it('validates strict voiceConfigResponseSchema payloads', () => {
    const valid = {
      provider: 'auto',
      preferredProvider: 'openai',
      openai: { configured: true, last4: '1234' },
      gemini: { configured: false, last4: null },
      broker: { configured: false, issuer: null },
      effective: { mode: 'ai_stream', source: 'custom_openai', provider: 'openai' },
      canManage: true,
    }
    expect(voiceConfigResponseSchema.parse(valid)).toEqual(valid)
    expect(voiceConfigResponseSchema.safeParse({ ...valid, extra: 1 }).success).toBe(false)
    expect(voiceConfigResponseSchema.safeParse({
      ...valid,
      openai: { configured: true, last4: '12345' },
    }).success).toBe(false)
    expect(voiceConfigResponseSchema.safeParse({
      ...valid,
      effective: { mode: 'unavailable', source: 'none', provider: 'none' },
    }).success).toBe(true)
    expect(voiceConfigResponseSchema.safeParse({
      ...valid,
      effective: { mode: 'system', source: 'system', provider: 'system' },
    }).success).toBe(false)
  })

  it('validates and trims voiceConfigPatchSchema and rejects invalid patches', () => {
    expect(voiceConfigPatchSchema.parse({
      provider: 'openai',
      preferredProvider: 'gemini',
      openaiApiKey: '  test-openai-key-1234  ',
    })).toEqual({
      provider: 'openai',
      preferredProvider: 'gemini',
      openaiApiKey: 'test-openai-key-1234',
    })

    expect(voiceConfigPatchSchema.safeParse({}).success).toBe(false)
    expect(voiceConfigPatchSchema.safeParse({ openaiApiKey: 'abc' }).success).toBe(false)
    expect(voiceConfigPatchSchema.safeParse({ geminiApiKey: '   ab   ' }).success).toBe(false)
    expect(voiceConfigPatchSchema.safeParse({ openaiApiKey: 'x'.repeat(513) }).success).toBe(false)
    expect(voiceConfigPatchSchema.safeParse({ geminiApiKey: 'bad key\n' }).success).toBe(false)
    expect(voiceConfigPatchSchema.safeParse({ provider: 'auto', extra: true }).success).toBe(false)
  })

  it('validates voiceClientFrameSchema and voiceServerFrameSchema', () => {
    expect(voiceClientFrameSchema.parse({ type: 'start' })).toEqual({ type: 'start', sampleRate: 24000 })
    expect(voiceClientFrameSchema.parse({ type: 'start', sampleRate: 16000 })).toEqual({ type: 'start', sampleRate: 16000 })
    expect(voiceClientFrameSchema.parse({ type: 'stop' })).toEqual({ type: 'stop' })
    expect(voiceClientFrameSchema.parse({ type: 'cancel' })).toEqual({ type: 'cancel' })

    expect(voiceClientFrameSchema.safeParse({ type: 'start', sampleRate: 48000 }).success).toBe(false)
    expect(voiceClientFrameSchema.safeParse({ type: 'start', extra: 1 }).success).toBe(false)
    expect(voiceClientFrameSchema.safeParse({ type: 'ping' }).success).toBe(false)

    expect(voiceServerFrameSchema.parse({
      type: 'ready',
      sessionId: 'sess-1',
      provider: 'gemini',
      source: 'broker',
      sampleRate: 16000,
    })).toEqual({
      type: 'ready',
      sessionId: 'sess-1',
      provider: 'gemini',
      source: 'broker',
      sampleRate: 16000,
    })
    expect(voiceServerFrameSchema.parse({ type: 'interim', segmentId: 'seg-1', text: '你' })).toBeTruthy()
    expect(voiceServerFrameSchema.parse({ type: 'final', segmentId: 'seg-1', text: '你好' })).toBeTruthy()
    expect(voiceServerFrameSchema.parse({ type: 'done' })).toEqual({ type: 'done' })
    expect(voiceServerFrameSchema.parse({ type: 'error', code: 'auth-failed' })).toEqual({
      type: 'error',
      code: 'auth-failed',
    })

    expect(voiceServerFrameSchema.safeParse({
      type: 'ready',
      sessionId: '',
      provider: 'openai',
      source: 'custom',
      sampleRate: 24000,
    }).success).toBe(false)
    expect(voiceServerFrameSchema.safeParse({ type: 'error', code: 'raw-stack-trace' }).success).toBe(false)
    expect(voiceServerFrameSchema.safeParse({ type: 'done', extra: 1 }).success).toBe(false)
  })
})
