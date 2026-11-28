import type { Page } from '@playwright/test'

export type VoiceStub = {
  calls: string[]
  result: (text: string) => void
  error: (code: string) => void
}

export async function installVoiceStub(page: Page) {
  await page.addInitScript(() => {
    const stub: VoiceStub = { calls: [], result: () => undefined, error: () => undefined }
    class Recognition {
      onresult?: (event: { resultIndex: number; results: { isFinal: boolean; 0: { transcript: string } }[] }) => void
      onerror?: (event: { error: string }) => void
      start() {
        const { onresult, onerror } = this
        stub.result = (transcript) => onresult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript } }] })
        stub.error = (error) => onerror?.({ error })
        stub.calls.push('start')
      }
      abort() { stub.calls.push('abort') }
    }
    Object.defineProperty(window, 'SpeechRecognition', { value: undefined })
    Object.defineProperty(window, 'webkitSpeechRecognition', { value: Recognition })
    Object.defineProperty(window, 'speechSynthesis', { value: {
      speak: () => stub.calls.push('speak'),
      cancel: () => stub.calls.push('stop-speaking'),
    } })
    Object.defineProperty(window, 'voiceStub', { value: stub })
  })
}
