import { describe, expect, it, vi } from 'vitest'
import { createVoiceController } from '../src/framework/voice/voice-controller.ts'
import type { VoiceBackend } from '../src/framework/voice/voice-controller.ts'

function fixture() {
  const captures: Parameters<NonNullable<VoiceBackend['capture']>>[0][] = []
  const abort = vi.fn()
  const track = { stop: vi.fn() }
  const start = vi.fn()
  const stopSpeaking = vi.fn()
  const speak = vi.fn()
  const state = vi.fn()
  const transcript = vi.fn()
  const controller = createVoiceController({
    capture(callbacks) {
      captures.push(callbacks)
      return { start, abort, tracks: [track] }
    },
    speak, stopSpeaking,
  }, state, transcript)
  return { controller, captures, transcript, state, abort, track, start, stopSpeaking, speak }
}

describe('voice controller', () => {
  it('gates missing browser recognition independently of synthesis', () => {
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

  it('discards late results, errors and end events after switching capture generations', () => {
    const { controller, captures, transcript, state } = fixture()
    controller.start()
    const first = controller.captureGeneration
    controller.start()
    expect(captures).toHaveLength(1)
    controller.cancel()
    controller.start()
    expect(controller.captureGeneration).toBeGreaterThan(first)
    captures[0]?.result('旧草稿')
    captures[0]?.error('network')
    captures[0]?.end()
    expect(state).toHaveBeenLastCalledWith({ listening: true, error: null })
    captures[1]?.result(' 新草稿 ')
    captures[1]?.end()
    captures[1]?.result('迟到的语音')
    expect(transcript.mock.calls).toEqual([['新草稿']])
    expect(state).toHaveBeenLastCalledWith({ listening: false, error: null })
  })

  it.each([
    ['not-allowed', 'permission'], ['service-not-allowed', 'permission'], ['no-speech', 'no-speech'],
    ['aborted', 'aborted'], ['network', 'network'], ['audio-capture', 'unavailable'],
  ])('maps %s to %s without changing the transcript', (code, expected) => {
    const { controller, captures, transcript, state, abort } = fixture()
    controller.start()
    captures[0]?.error(code)
    expect(state).toHaveBeenLastCalledWith({ listening: false, error: expected })
    expect(transcript).not.toHaveBeenCalled()
    expect(abort).toHaveBeenCalledOnce()
  })

  it.each(['background', 'pagehide', 'send', 'cancel', 'gateway switch'])('releases capture and synthesis on %s', () => {
    const { controller, abort, track, stopSpeaking, state, captures, transcript } = fixture()
    controller.start()
    stopSpeaking.mockClear()
    controller.cancel()
    captures[0]?.result('迟到的语音')
    expect(abort).toHaveBeenCalledOnce()
    expect(track.stop).toHaveBeenCalledOnce()
    expect(stopSpeaking).toHaveBeenCalledOnce()
    expect(transcript).not.toHaveBeenCalled()
    expect(state).toHaveBeenLastCalledWith({ listening: false, error: null })
  })
})
