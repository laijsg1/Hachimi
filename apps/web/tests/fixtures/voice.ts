import type { Page } from '@playwright/test'

export { startLoopbackSttBroker } from '../../../../tools/hachimi-ctl/tests/support/stt-broker.ts'
export type { LoopbackBrokerSession } from '../../../../tools/hachimi-ctl/tests/support/stt-broker.ts'

export type FakeAudioStats = {
  calls: string[]
  pcmFrames: number
  audioContextsClosed: number
  tracksStopped: number
  lastWorkletUrl: string | null
  emitPcm: () => void
  interrupt: () => void
  endTrack: () => void
}

export async function installFakeAudioCapture(page: Page, options?: { denyPermission?: boolean }) {
  await page.addInitScript(({ denyPermission }) => {
    const stats: {
      calls: string[]
      pcmFrames: number
      audioContextsClosed: number
      tracksStopped: number
      lastWorkletUrl: string | null
      emitPcm: () => void
      interrupt: () => void
      endTrack: () => void
    } = {
      calls: [],
      pcmFrames: 0,
      audioContextsClosed: 0,
      tracksStopped: 0,
      lastWorkletUrl: null,
      emitPcm: () => undefined,
      interrupt: () => undefined,
      endTrack: () => undefined,
    }

    let activePort: { onmessage: ((event: MessageEvent<unknown>) => void) | null } | null = null
    let activeTrack: { onended: (() => void) | null } | null = null
    let activeContext: { state: string; dispatchEvent: (event: Event) => boolean } | null = null

    function pushPcmFrame() {
      if (!activePort?.onmessage) return
      const buffer = new Int16Array(2400)
      for (let i = 0; i < buffer.length; i += 1) buffer[i] = (i % 64) * 100
      stats.pcmFrames += 1
      activePort.onmessage({ data: { type: 'pcm', buffer: buffer.buffer } } as MessageEvent<unknown>)
    }

    stats.emitPcm = pushPcmFrame
    stats.interrupt = () => {
      if (!activeContext) return
      activeContext.state = 'interrupted'
      activeContext.dispatchEvent(new Event('statechange'))
    }
    stats.endTrack = () => {
      activeTrack?.onended?.()
    }

    class FakeTrack {
      kind = 'audio'
      onended: (() => void) | null = null
      stop() {
        stats.tracksStopped += 1
        stats.calls.push('track-stop')
      }
    }

    class FakeMediaStream {
      private tracks: FakeTrack[]
      constructor() {
        const track = new FakeTrack()
        activeTrack = track
        this.tracks = [track]
      }
      getTracks() {
        return this.tracks
      }
      getAudioTracks() {
        return this.tracks
      }
    }

    class FakeAudioWorkletNode {
      port = {
        onmessage: null as ((event: MessageEvent<unknown>) => void) | null,
        postMessage(message: { type?: string }) {
          stats.calls.push('worklet:' + (message?.type ?? 'unknown'))
          if (message?.type === 'flush') pushPcmFrame()
        },
      }
      constructor() {
        activePort = this.port
        queueMicrotask(() => pushPcmFrame())
      }
      connect() {
        stats.calls.push('worklet-connect')
      }
      disconnect() {
        stats.calls.push('worklet-disconnect')
      }
    }

    class FakeAudioContext extends EventTarget {
      state = 'suspended'
      destination = {}
      audioWorklet = {
        async addModule(url: string) {
          stats.lastWorkletUrl = url
          stats.calls.push('addModule')
        },
      }
      constructor() {
        super()
        activeContext = this
        stats.calls.push('audioContext-create')
      }
      async resume() {
        if (this.state === 'suspended') this.state = 'running'
        stats.calls.push('audioContext-resume')
      }
      createMediaStreamSource() {
        return {
          connect() {
            stats.calls.push('source-connect')
          },
          disconnect() {
            stats.calls.push('source-disconnect')
          },
        }
      }
      createGain() {
        return {
          gain: { value: 1 },
          connect() {
            stats.calls.push('gain-connect')
          },
          disconnect() {
            stats.calls.push('gain-disconnect')
          },
        }
      }
      async close() {
        if (this.state !== 'closed') {
          this.state = 'closed'
          stats.audioContextsClosed += 1
          stats.calls.push('audioContext-close')
        }
      }
    }

    Object.defineProperty(window, 'SpeechRecognition', { value: undefined, configurable: true })
    Object.defineProperty(window, 'webkitSpeechRecognition', { value: undefined, configurable: true })
    Object.defineProperty(window, 'AudioContext', { value: FakeAudioContext, configurable: true })
    Object.defineProperty(window, 'AudioWorkletNode', { value: FakeAudioWorkletNode, configurable: true })
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        async getUserMedia() {
          stats.calls.push('getUserMedia')
          if (denyPermission) {
            throw new DOMException('Denied', 'NotAllowedError')
          }
          return new FakeMediaStream()
        },
      },
    })
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: {
        speak: () => stats.calls.push('speak'),
        cancel: () => stats.calls.push('stop-speaking'),
      },
    })
    Object.defineProperty(window, '__voiceAudioFixture', { value: stats, configurable: true })
  }, { denyPermission: Boolean(options?.denyPermission) })
}

export async function getFakeAudioStats(page: Page): Promise<Omit<FakeAudioStats, 'emitPcm' | 'interrupt' | 'endTrack'>> {
  return page.evaluate(() => {
    const fixture = Reflect.get(window, '__voiceAudioFixture') as FakeAudioStats
    return {
      calls: [...fixture.calls],
      pcmFrames: fixture.pcmFrames,
      audioContextsClosed: fixture.audioContextsClosed,
      tracksStopped: fixture.tracksStopped,
      lastWorkletUrl: fixture.lastWorkletUrl,
    }
  })
}
