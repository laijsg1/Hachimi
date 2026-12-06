import { describe, expect, it, vi } from 'vitest'
import { createVoiceController } from '../src/framework/voice/voice-controller.ts'
import type { VoiceBackend, VoiceCaptureCallbacks } from '../src/framework/voice/voice-controller.ts'
import type { VoiceDraftFrame } from '../src/framework/voice/voice-draft.ts'

function fixture() {
  const captures: VoiceCaptureCallbacks[] = []
  const start = vi.fn()
  const stop = vi.fn()
  const abort = vi.fn()
  const track = { stop: vi.fn() }
  const stopSpeaking = vi.fn()
  const speak = vi.fn()
  const state = vi.fn()
  const frames: VoiceDraftFrame[] = []
  const controller = createVoiceController(
    {
      capture(callbacks) {
        captures.push(callbacks)
        return { start, stop, abort, tracks: [track] }
      },
      speak,
      stopSpeaking,
    },
    state,
    (frame) => frames.push(frame),
  )
  return { controller, captures, frames, state, start, stop, abort, track, stopSpeaking, speak }
}

describe('voice controller (AI streaming)', () => {
  it('gates missing audio capture independently of speech synthesis', () => {
    const update = vi.fn()
    const speak = vi.fn()
    const controller = createVoiceController({ speak }, update, vi.fn())
    expect(controller.supported).toBe(false)
    controller.start()
    expect(update).not.toHaveBeenCalled()
    controller.speak?.('朗读')
    expect(speak).toHaveBeenCalledWith('朗读')
    expect(createVoiceController({}, vi.fn(), vi.fn()).speak).toBeUndefined()
  })

  it('transitions connecting -> listening -> finalizing -> idle with listening=true throughout active phases', () => {
    const { controller, captures, frames, state, start, stop, abort } = fixture()
    controller.start()
    expect(start).toHaveBeenCalledOnce()
    expect(state).toHaveBeenLastCalledWith({
      phase: 'connecting',
      listening: true,
      error: null,
      activeSource: null,
    })

    captures[0]?.ready({ provider: 'openai', source: 'broker' })
    expect(state).toHaveBeenLastCalledWith({
      phase: 'listening',
      listening: true,
      error: null,
      activeSource: { provider: 'openai', source: 'broker' },
    })

    captures[0]?.interim('seg-1', '你好')
    controller.stop()
    expect(stop).toHaveBeenCalledOnce()
    expect(abort).not.toHaveBeenCalled()
    expect(state).toHaveBeenLastCalledWith({
      phase: 'finalizing',
      listening: true,
      error: null,
      activeSource: { provider: 'openai', source: 'broker' },
    })

    // Repeated stop() is ignored while finalizing
    controller.stop()
    expect(stop).toHaveBeenCalledOnce()

    // Final frames arriving during finalizing are still delivered before done()
    captures[0]?.final('seg-1', '你好世界')
    captures[0]?.done()
    expect(frames).toEqual([
      { type: 'interim', segmentId: 'seg-1', text: '你好' },
      { type: 'final', segmentId: 'seg-1', text: '你好世界' },
    ])
    expect(state).toHaveBeenLastCalledWith({
      phase: 'idle',
      listening: false,
      error: null,
      activeSource: null,
    })
  })

  it('transitions to finalizing on audio interruption so final transcription is flushed', () => {
    const { controller, captures, state, stop, abort } = fixture()
    controller.start()
    captures[0]?.ready({ provider: 'gemini', source: 'custom' })
    captures[0]?.interrupted()

    expect(stop).toHaveBeenCalledOnce()
    expect(abort).not.toHaveBeenCalled()
    expect(state).toHaveBeenLastCalledWith({
      phase: 'finalizing',
      listening: true,
      error: null,
      activeSource: { provider: 'gemini', source: 'custom' },
    })

    captures[0]?.done()
    expect(state).toHaveBeenLastCalledWith({
      phase: 'idle',
      listening: false,
      error: null,
      activeSource: null,
    })
  })

  it('discards late frames, ready, errors and done events after switching capture generations', () => {
    const { controller, captures, frames, state } = fixture()
    controller.start()
    const first = controller.captureGeneration
    controller.start()
    expect(captures).toHaveLength(1)
    controller.cancel()
    controller.start()
    expect(controller.captureGeneration).toBeGreaterThan(first)

    captures[0]?.ready({ provider: 'openai', source: 'custom' })
    captures[0]?.interim('old', '旧预览')
    captures[0]?.final('old', '旧定稿')
    captures[0]?.error('network')
    captures[0]?.done()

    expect(frames).toEqual([])
    expect(state).toHaveBeenLastCalledWith({
      phase: 'connecting',
      listening: true,
      error: null,
      activeSource: null,
    })

    captures[1]?.ready({ provider: 'gemini', source: 'broker' })
    captures[1]?.final('seg-1', '新草稿')
    captures[1]?.done()
    captures[1]?.final('seg-2', '迟到的语音')

    expect(frames).toEqual([{ type: 'final', segmentId: 'seg-1', text: '新草稿' }])
    expect(state).toHaveBeenLastCalledWith({
      phase: 'idle',
      listening: false,
      error: null,
      activeSource: null,
    })
  })

  it.each([
    ['not-allowed', 'permission'],
    ['service-not-allowed', 'permission'],
    ['NotAllowedError', 'permission'],
    ['SecurityError', 'permission'],
    ['no-speech', 'no-speech'],
    ['aborted', 'aborted'],
    ['network', 'network'],
    ['rate-limited', 'rate-limited'],
    ['quota-exceeded', 'quota-exceeded'],
    ['auth-failed', 'auth-failed'],
    ['audio-capture', 'unavailable'],
  ])('maps %s to %s without emitting transcript frames', (code, expected) => {
    const { controller, captures, frames, state, abort } = fixture()
    controller.start()
    captures[0]?.error(code)
    expect(state).toHaveBeenLastCalledWith({
      phase: 'idle',
      listening: false,
      error: expected,
      activeSource: null,
    })
    expect(frames).toEqual([])
    expect(abort).toHaveBeenCalledOnce()
  })

  it.each(['background', 'pagehide', 'send', 'cancel', 'gateway switch'])('releases capture and synthesis immediately on %s', () => {
    const { controller, abort, track, stopSpeaking, state, captures, frames } = fixture()
    controller.start()
    stopSpeaking.mockClear()
    controller.cancel()
    captures[0]?.final('seg-1', '迟到的语音')

    expect(abort).toHaveBeenCalledOnce()
    expect(track.stop).toHaveBeenCalledOnce()
    expect(stopSpeaking).toHaveBeenCalledOnce()
    expect(frames).toEqual([])
    expect(state).toHaveBeenLastCalledWith({
      phase: 'idle',
      listening: false,
      error: null,
      activeSource: null,
    })
  })
})
