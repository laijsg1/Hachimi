import { randomUUID } from 'node:crypto'
import type { openDatabase } from '../db/database.ts'
import { voiceClientFrameSchema } from '@hachimi/protocol'
import type { VoiceServerFrame } from '@hachimi/protocol'
import type { OutboundHttp } from '../security/outbound-http.ts'
import type { OutboundWs } from '../security/outbound-ws.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { createVoiceBrokerClient } from './voice-broker-client.ts'
import { createVoiceConfig } from './voice-config.ts'
import { createGeminiVoiceAdapter } from './voice-gemini.ts'
import { createOpenAiVoiceAdapter } from './voice-openai.ts'
import type { VoiceUpstreamAdapter } from './voice-upstream.ts'

const maxSessionPcmBytes = 14_400_000
const maxFrameBytes = 64 * 1024
const idleTimeoutMs = 45_000
const stopSafetyTimeoutMs = 6_500

export type VoiceServiceOptions = {
  db: ReturnType<typeof openDatabase>
  vault: VaultStore
  outbound: OutboundHttp
  outboundWs: OutboundWs
  sttBrokerUrl?: string
  sttBrokerRegistrationToken?: string
  testOrigins?: { openaiWsOrigin?: string; geminiWsOrigin?: string }
}

export function createVoiceService(options: VoiceServiceOptions) {
  const brokerClient = options.sttBrokerUrl
    ? createVoiceBrokerClient({
      db: options.db,
      vault: options.vault,
      outbound: options.outbound,
      outboundWs: options.outboundWs,
      brokerUrl: options.sttBrokerUrl,
      registrationToken: options.sttBrokerRegistrationToken,
    })
    : undefined

  const config = createVoiceConfig({
    db: options.db,
    vault: options.vault,
    brokerIssuer: brokerClient?.issuer,
  })

  const activeSessions = new Set<() => void>()

  function openSession(callbacks: {
    sendFrame: (frame: VoiceServerFrame) => void
    closeSocket: (code?: number) => void
  }) {
    let state: 'idle' | 'streaming' | 'stopping' | 'closed' = 'idle'
    let adapter: VoiceUpstreamAdapter | null = null
    let receivedBytes = 0
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let stopTimer: ReturnType<typeof setTimeout> | undefined

    function clearTimers() {
      if (idleTimer) {
        clearTimeout(idleTimer)
        idleTimer = undefined
      }
      if (stopTimer) {
        clearTimeout(stopTimer)
        stopTimer = undefined
      }
    }

    function teardown(closeCode?: number) {
      if (state === 'closed') return
      state = 'closed'
      clearTimers()
      activeSessions.delete(closeSession)
      const current = adapter
      adapter = null
      current?.close()
      callbacks.closeSocket(closeCode)
    }

    function closeSession() {
      teardown(1000)
    }

    function fail(code: Extract<VoiceServerFrame, { type: 'error' }>['code'], closeCode = 1000) {
      if (state === 'closed') return
      callbacks.sendFrame({ type: 'error', code })
      teardown(closeCode)
    }

    function resetIdleTimer() {
      if (state === 'closed' || state === 'stopping') return
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        if (state === 'idle' || state === 'streaming') fail('no-speech')
      }, idleTimeoutMs).unref()
    }

    function beginStop() {
      if (state !== 'streaming') return
      state = 'stopping'
      clearTimers()
      stopTimer = setTimeout(() => {
        if (state === 'closed') return
        callbacks.sendFrame({ type: 'done' })
        teardown(1000)
      }, stopSafetyTimeoutMs).unref()
      adapter?.stop()
    }

    activeSessions.add(closeSession)
    resetIdleTimer()

    function onText(raw: string) {
      if (state === 'closed') return
      let json: unknown
      try {
        json = JSON.parse(raw)
      } catch {
        return fail('unavailable', 1003)
      }
      const parsed = voiceClientFrameSchema.safeParse(json)
      if (!parsed.success) return fail('unavailable', 1003)
      const frame = parsed.data

      if (frame.type === 'cancel') {
        teardown(1000)
        return
      }
      if (frame.type === 'stop') {
        beginStop()
        return
      }
      if (state !== 'idle') return fail('unavailable', 1008)

      const route = config.resolveRoute()
      if (route.mode === 'unavailable') return fail('unavailable')

      const sampleRate: 24000 | 16000 = route.provider === 'openai' ? 24000 : frame.sampleRate
      state = 'streaming'
      resetIdleTimer()

      const onAdapterEvent = (event: Parameters<Parameters<typeof createOpenAiVoiceAdapter>[0]['onEvent']>[0]) => {
        if (state === 'closed') return
        if (event.type === 'done' || event.type === 'error') {
          callbacks.sendFrame(event)
          teardown(1000)
          return
        }
        callbacks.sendFrame(event)
      }

      try {
        if (route.source === 'custom_openai') {
          const apiKey = route.readKey()
          callbacks.sendFrame({
            type: 'ready',
            sessionId: randomUUID(),
            provider: 'openai',
            source: 'custom',
            sampleRate,
          })
          adapter = createOpenAiVoiceAdapter({
            apiKey,
            sampleRate,
            outboundWs: options.outboundWs,
            wsOrigin: options.testOrigins?.openaiWsOrigin,
            onEvent: onAdapterEvent,
          })
        } else if (route.source === 'custom_gemini') {
          const apiKey = route.readKey()
          callbacks.sendFrame({
            type: 'ready',
            sessionId: randomUUID(),
            provider: 'gemini',
            source: 'custom',
            sampleRate,
          })
          adapter = createGeminiVoiceAdapter({
            apiKey,
            sampleRate,
            outboundWs: options.outboundWs,
            wsOrigin: options.testOrigins?.geminiWsOrigin,
            onEvent: onAdapterEvent,
          })
        } else {
          callbacks.sendFrame({
            type: 'ready',
            sessionId: randomUUID(),
            provider: route.provider,
            source: 'broker',
            sampleRate,
          })
          adapter = brokerClient!.openStream({ sampleRate, onEvent: onAdapterEvent })
        }
      } catch {
        fail('unavailable')
      }
    }

    function onBinary(bytes: Buffer) {
      if (state !== 'streaming') return
      if (bytes.byteLength > maxFrameBytes) return fail('unavailable', 1009)
      if (bytes.byteLength === 0) return
      resetIdleTimer()

      const remaining = maxSessionPcmBytes - receivedBytes
      if (remaining <= 0) {
        beginStop()
        return
      }
      if (bytes.byteLength > remaining) {
        const aligned = remaining - (remaining % 2)
        if (aligned >= 2) {
          receivedBytes += aligned
          adapter?.sendAudio(bytes.subarray(0, aligned))
        }
        beginStop()
        return
      }

      receivedBytes += bytes.byteLength
      adapter?.sendAudio(bytes)
    }

    return { onText, onBinary, close: closeSession }
  }

  return {
    getConfig: config.getConfig,
    patchConfig: config.patchConfig,
    deleteKey: config.deleteKey,
    resolveRoute: config.resolveRoute,
    openSession,
    close() {
      for (const close of [...activeSessions]) close()
    },
  }
}

export type VoiceService = ReturnType<typeof createVoiceService>
