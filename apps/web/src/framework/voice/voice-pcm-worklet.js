const TARGET_SAMPLE_RATE = 24000
const FRAME_SAMPLES = 2400

class VoicePcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    const rate = typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : 48000
    this.inputRate = rate
    this.step = rate / TARGET_SAMPLE_RATE
    this.taps = rate > TARGET_SAMPLE_RATE ? Math.max(2, Math.round(rate / TARGET_SAMPLE_RATE)) : 1
    this.filterRing = new Float32Array(this.taps)
    this.filterIndex = 0
    this.filterCount = 0
    this.filterSum = 0
    this.lastFiltered = 0
    this.phase = 0
    this.stopped = false
    this.buffer = new ArrayBuffer(FRAME_SAMPLES * 2)
    this.view = new DataView(this.buffer)
    this.offset = 0

    this.port.onmessage = (event) => {
      const type = event.data && event.data.type
      if (type === 'flush') {
        this.flush()
      } else if (type === 'stop') {
        this.flush()
        this.stopped = true
      }
    }
  }

  flush() {
    if (this.offset <= 0) return
    const tail = this.buffer.slice(0, this.offset * 2)
    this.offset = 0
    this.port.postMessage({ type: 'pcm', buffer: tail }, [tail])
  }

  pushSample(sample) {
    const clamped = Math.max(-1, Math.min(1, sample))
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff)
    this.view.setInt16(this.offset * 2, int16, true)
    this.offset += 1
    if (this.offset === FRAME_SAMPLES) {
      const completed = this.buffer
      this.buffer = new ArrayBuffer(FRAME_SAMPLES * 2)
      this.view = new DataView(this.buffer)
      this.offset = 0
      this.port.postMessage({ type: 'pcm', buffer: completed }, [completed])
    }
  }

  lowPass(sample) {
    if (this.taps === 1) return sample
    if (this.filterCount < this.taps) {
      this.filterCount += 1
    } else {
      this.filterSum -= this.filterRing[this.filterIndex]
    }
    this.filterRing[this.filterIndex] = sample
    this.filterSum += sample
    this.filterIndex = (this.filterIndex + 1) % this.taps
    return this.filterSum / this.filterCount
  }

  process(inputs) {
    if (this.stopped) return false
    const input = inputs[0] && inputs[0][0]
    if (!input || input.length === 0) return true

    if (this.inputRate === TARGET_SAMPLE_RATE) {
      for (let i = 0; i < input.length; i += 1) {
        this.pushSample(input[i])
      }
      return true
    }

    const filtered = new Float32Array(input.length)
    for (let i = 0; i < input.length; i += 1) {
      filtered[i] = this.lowPass(input[i])
    }

    while (Math.floor(this.phase) + 1 < input.length) {
      const idx0 = Math.floor(this.phase)
      const idx1 = idx0 + 1
      const frac = this.phase - idx0
      const s0 = idx0 < 0 ? this.lastFiltered : filtered[idx0]
      const s1 = filtered[idx1]
      this.pushSample(s0 + (s1 - s0) * frac)
      this.phase += this.step
    }

    this.lastFiltered = filtered[input.length - 1]
    this.phase -= input.length
    return true
  }
}

registerProcessor('voice-pcm-processor', VoicePcmProcessor)
