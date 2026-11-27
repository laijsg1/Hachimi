import { useEffect, useRef, useState } from 'react'
import { scanWebPairingCode } from '../native/pairing-scanner.ts'
import { Button } from '../vendor/ui/button.tsx'

export function PairingScanner({ onCode, onClose }: { onCode: (value: string) => void; onClose: () => void }) {
  const preview = useRef<HTMLVideoElement>(null)
  const [message, setMessage] = useState('')
  const complete = useRef(onCode)
  useEffect(() => { complete.current = onCode }, [onCode])

  useEffect(() => {
    const video = preview.current
    if (!video) return
    const life = new AbortController()
    void scanWebPairingCode(video, life.signal, () => setMessage('请对准 Hachimi 配对二维码')).then((code) => {
      if (!life.signal.aborted && code) complete.current(code)
    }, (error: unknown) => {
      if (!life.signal.aborted) setMessage(error instanceof Error ? error.message : '无法使用相机，可以输入配对码')
    })
    return () => life.abort()
  }, [])

  return (
    <div className="settings-row flex-col items-stretch!" aria-label="二维码相机">
      <video ref={preview} muted playsInline aria-label="相机预览" className="aspect-video w-full rounded bg-black" />
      {message && <p role="status" className="text-muted-foreground">{message}</p>}
      <Button type="button" variant="secondary" className="self-end rounded-full" onClick={onClose}>关闭相机</Button>
    </div>
  )
}
