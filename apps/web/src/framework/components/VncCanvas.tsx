import { useEffect, useRef, useState } from 'react'

import type RFBType from '@novnc/novnc'
import { scheduleKeyboardFocusRestore, VncKeyboard } from './VncKeyboard.tsx'

type RfbSession = RFBType & { focusOnClick?: boolean }
export type VncQualityPreset = 'fluid' | 'sharp'

export function vncQualityLevels(preset: VncQualityPreset, mobile: boolean) {
  if (preset === 'sharp') return { qualityLevel: 7, compressionLevel: 3 }
  return mobile ? { qualityLevel: 4, compressionLevel: 6 } : { qualityLevel: 5, compressionLevel: 5 }
}

export function VncCanvas({
  url, viewOnly, softKeyboard, qualityLevel = 5, compressionLevel = 5,
}: {
  url: string
  viewOnly: boolean
  softKeyboard: boolean
  qualityLevel?: number
  compressionLevel?: number
}) {
  const rfb = useRef<RfbSession>(null)
  const host = useRef<HTMLDivElement>(null)
  const keyboardInput = useRef<HTMLTextAreaElement>(null)
  const keyboardOpenRef = useRef(false)
  const qualityRef = useRef({ qualityLevel, compressionLevel })
  qualityRef.current = { qualityLevel, compressionLevel }
  const [keyboardOpen, setKeyboardOpen] = useState(false)
  const [status, setStatus] = useState('正在连接云电脑…')

  useEffect(() => {
    if (!rfb.current) return
    rfb.current.qualityLevel = qualityLevel
    rfb.current.compressionLevel = compressionLevel
  }, [qualityLevel, compressionLevel])

  useEffect(() => {
    const active = softKeyboard && !viewOnly && !status && keyboardOpen
    keyboardOpenRef.current = active
    if (rfb.current) rfb.current.focusOnClick = !active
    if (viewOnly || !softKeyboard || status) setKeyboardOpen(false)
  }, [softKeyboard, viewOnly, status, keyboardOpen])

  useEffect(() => {
    const target = host.current
    if (!target || !softKeyboard || viewOnly) return
    const restore = () => scheduleKeyboardFocusRestore(keyboardInput, () => keyboardOpenRef.current)
    target.addEventListener('pointerup', restore, true)
    target.addEventListener('touchend', restore, true)
    return () => {
      target.removeEventListener('pointerup', restore, true)
      target.removeEventListener('touchend', restore, true)
    }
  }, [softKeyboard, viewOnly])

  useEffect(() => {
    const target = host.current
    if (!target) return
    let disposed = false
    let disconnect: (() => void) | undefined

    void import('@novnc/novnc').then(({ default: RFB }) => {
      if (disposed) return
      const channel = new WebSocket(url)
      let session: RfbSession
      try {
        session = new RFB(target, channel, { shared: true }) as RfbSession
      } catch (error) {
        channel.close()
        throw error
      }
      session.viewOnly = viewOnly
      session.scaleViewport = true
      session.qualityLevel = qualityRef.current.qualityLevel
      session.compressionLevel = qualityRef.current.compressionLevel
      const connected = () => {
        rfb.current = session
        session.qualityLevel = qualityRef.current.qualityLevel
        session.compressionLevel = qualityRef.current.compressionLevel
        session.focusOnClick = !keyboardOpenRef.current
        setStatus('')
      }
      let disconnected = false
      const closed = () => {
        disconnected = true
        rfb.current = null
        setStatus('云电脑已断开，请重新选择模式')
      }
      session.addEventListener('connect', connected)
      session.addEventListener('disconnect', closed)
      disconnect = () => {
        session.removeEventListener('connect', connected)
        session.removeEventListener('disconnect', closed)
        if (!disconnected) session.disconnect()
      }
    }).catch(() => { if (!disposed) setStatus('无法连接云电脑，请换取新票后重试') })

    return () => {
      disposed = true
      rfb.current = null
      disconnect?.()
    }
  }, [url, viewOnly])

  return (
    <>
      {softKeyboard && !viewOnly && (
        <VncKeyboard
          disabled={Boolean(status)}
          open={keyboardOpen}
          onOpenChange={setKeyboardOpen}
          inputRef={keyboardInput}
          sendKey={(key) => rfb.current?.sendKey(key)}
        />
      )}
      {status && <p role="status" className="px-4 py-2 text-sm text-muted-foreground">{status}</p>}
      <div ref={host} aria-label="云电脑画面" data-vnc-takeover={!viewOnly || undefined} className="min-h-0 flex-1 overflow-hidden bg-(--screen-background)" />
    </>
  )
}
