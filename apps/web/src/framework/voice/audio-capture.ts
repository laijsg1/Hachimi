import workletUrl from './voice-pcm-worklet.js?url'

export const VOICE_SAMPLE_RATE = 24000
export const MAX_PRE_READY_FRAMES = 30

export function isAudioCaptureSupported(): boolean {
  return Boolean(
    globalThis.isSecureContext
    && typeof globalThis.navigator?.mediaDevices?.getUserMedia === 'function'
    && typeof globalThis.AudioWorkletNode === 'function',
  )
}

export function createPcmRingBuffer(maxFrames = MAX_PRE_READY_FRAMES) {
  const frames: ArrayBuffer[] = []

  return {
    push(frame: ArrayBuffer) {
      if (maxFrames <= 0) return
      if (frames.length >= maxFrames) frames.shift()
      frames.push(frame)
    },
    flush(send: (frame: ArrayBuffer) => void) {
      while (frames.length > 0) {
        const next = frames.shift()
        if (next) send(next)
      }
    },
    clear() {
      frames.length = 0
    },
    get size() {
      return frames.length
    },
  }
}

export type AudioCaptureHandle = {
  stop: () => void
  abort: () => void
  tracks: () => MediaStreamTrack[]
}

export function startAudioCapture(options: {
  onFrame: (frame: ArrayBuffer) => void
  onError: (code: string) => void
  onInterrupted: () => void
}): AudioCaptureHandle {
  const context = new AudioContext()
  const resumePromise = context.resume().catch(() => undefined)
  const streamPromise = navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    },
  })

  let stream: MediaStream | undefined
  let source: MediaStreamAudioSourceNode | undefined
  let worklet: AudioWorkletNode | undefined
  let mute: GainNode | undefined
  let closed = false

  function cleanup() {
    if (closed) return
    closed = true
    context.removeEventListener('statechange', onStateChange)
    if (worklet) {
      worklet.port.onmessage = null
      try { worklet.disconnect() } catch { /* node may already be disconnected */ }
      worklet = undefined
    }
    if (source) {
      try { source.disconnect() } catch { /* node may already be disconnected */ }
      source = undefined
    }
    if (mute) {
      try { mute.disconnect() } catch { /* node may already be disconnected */ }
      mute = undefined
    }
    if (stream) {
      for (const track of stream.getTracks()) {
        track.onended = null
        try { track.stop() } catch { /* track may already be stopped */ }
      }
    }
    if (context.state !== 'closed') {
      void context.close().catch(() => undefined)
    }
  }

  function onStateChange() {
    if (closed) return
    if ((context.state as string) === 'interrupted') {
      options.onInterrupted()
    }
  }

  context.addEventListener('statechange', onStateChange)

  void (async () => {
    try {
      const resolvedStream = await streamPromise
      if (closed) {
        for (const track of resolvedStream.getTracks()) {
          try { track.stop() } catch { /* ignore */ }
        }
        return
      }
      stream = resolvedStream
      for (const track of resolvedStream.getAudioTracks()) {
        track.onended = () => {
          if (!closed) options.onInterrupted()
        }
      }
      await resumePromise
      if (closed) return
      await context.audioWorklet.addModule(workletUrl)
      if (closed) return

      source = context.createMediaStreamSource(resolvedStream)
      worklet = new AudioWorkletNode(context, 'voice-pcm-processor')
      mute = context.createGain()
      mute.gain.value = 0

      worklet.port.onmessage = (event: MessageEvent<unknown>) => {
        if (closed) return
        const payload = event.data as { type?: string; buffer?: unknown } | null
        if (payload?.type === 'pcm' && payload.buffer instanceof ArrayBuffer) {
          options.onFrame(payload.buffer)
        }
      }

      source.connect(worklet)
      worklet.connect(mute)
      mute.connect(context.destination)
    } catch (error) {
      if (closed) return
      cleanup()
      options.onError(error instanceof Error ? error.name : '')
    }
  })()

  return {
    stop() {
      if (closed) return
      try { worklet?.port.postMessage({ type: 'stop' }) } catch { /* port may be closed */ }
      cleanup()
    },
    abort() {
      if (closed) return
      try { worklet?.port.postMessage({ type: 'stop' }) } catch { /* port may be closed */ }
      cleanup()
    },
    tracks() {
      return stream ? stream.getTracks() : []
    },
  }
}
