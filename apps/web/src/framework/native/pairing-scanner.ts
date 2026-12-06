import { registerPlugin } from '@capacitor/core'
import { decodePairingBundle } from '@hachimi/protocol'
import { t } from '../i18n/index.ts'
import { inCapacitor, isIos } from './platform.ts'

const native = registerPlugin<{ scanPairingCode(options?: { cancelLabel?: string }): Promise<{ value: string | null }> }>('HachimiPairingScanner')

type Detector = {
  detect(video: HTMLVideoElement): Promise<{ rawValue: string }[]>
}
type DetectorAPI = new (options: { formats: string[] }) => Detector

function validPairing(value: string) {
  try { decodePairingBundle(value); return true }
  catch { return false }
}

export function hasNativePairingScanner() {
  return inCapacitor() && isIos()
}

export async function scanNativePairingCode() {
  const { value } = await native.scanPairingCode({ cancelLabel: t('common.cancel') })
  if (value !== null && !validPairing(value)) throw new Error(t('pairing.scanner.invalidQr'))
  return value
}

export async function scanWebPairingCode(video: HTMLVideoElement, signal: AbortSignal, onInvalid: () => void) {
  const { BarcodeDetector } = globalThis as typeof globalThis & { BarcodeDetector?: DetectorAPI }
  if (!BarcodeDetector || !navigator.mediaDevices?.getUserMedia) {
    throw new Error(t('pairing.scanner.browserUnsupported'))
  }
  const detector = new BarcodeDetector({ formats: ['qr_code'] })
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false })
  } catch {
    throw new Error(t('pairing.scanner.cameraUnavailable'))
  }
  function stop() {
    for (const track of stream.getTracks()) track.stop()
    if (video.srcObject === stream) video.srcObject = null
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    if (signal.aborted) return null
    video.srcObject = stream
    await video.play()
    while (!signal.aborted) {
      if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
        const codes = await detector.detect(video)
        for (const { rawValue } of codes) {
          if (validPairing(rawValue)) return rawValue
        }
        if (codes.length) onInvalid()
      }
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    return null
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
  }
}
