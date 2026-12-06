import { useEffect, useRef, useState } from 'react'
import { useI18n } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { scanWebPairingCode } from '../native/pairing-scanner.ts'
import { Button } from '../vendor/ui/button.tsx'

export function PairingScanner({ onCode, onClose }: { onCode: (value: string) => void; onClose: () => void }) {
  const { t } = useI18n()
  const preview = useRef<HTMLVideoElement>(null)
  const [message, setMessage] = useState<{ key: MessageKey } | { raw: string } | null>(null)
  const complete = useRef(onCode)
  useEffect(() => { complete.current = onCode }, [onCode])

  useEffect(() => {
    const video = preview.current
    if (!video) return
    const life = new AbortController()
    void scanWebPairingCode(video, life.signal, () => setMessage({ key: 'pairing.scanner.aimQr' })).then((code) => {
      if (!life.signal.aborted && code) complete.current(code)
    }, (error: unknown) => {
      if (!life.signal.aborted) {
        setMessage(error instanceof Error ? { raw: error.message } : { key: 'pairing.scanner.cameraUnavailable' })
      }
    })
    return () => life.abort()
  }, [])

  const messageText = message ? ('key' in message ? t(message.key) : message.raw) : ''

  return (
    <div className="settings-row flex-col items-stretch!" aria-label={t('pairing.scanner.cameraAria')}>
      <video ref={preview} muted playsInline aria-label={t('pairing.scanner.previewAria')} className="aspect-video w-full rounded bg-black" />
      {messageText && <p role="status" className="text-muted-foreground">{messageText}</p>}
      <Button type="button" variant="secondary" className="self-end rounded-full" onClick={onClose}>{t('pairing.scanner.closeCamera')}</Button>
    </div>
  )
}
