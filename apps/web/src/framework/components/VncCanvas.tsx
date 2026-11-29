import { useEffect, useRef, useState } from 'react'

import type RFBType from '@novnc/novnc'
import { VncKeyboard } from './VncKeyboard.tsx'

export function VncCanvas({ url, viewOnly, softKeyboard }: { url: string; viewOnly: boolean; softKeyboard: boolean }) {
  const rfb = useRef<RFBType>(null)
  const host = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState('正在连接云电脑…')
  useEffect(() => {
    const target = host.current
    if (!target) return
    let disposed = false
    let disconnect: (() => void) | undefined

    void import('@novnc/novnc').then(({ default: RFB }) => {
      if (disposed) return
      const channel = new WebSocket(url)
      let session: InstanceType<typeof RFB>
      try {
        session = new RFB(target, channel, { shared: true })
      } catch (error) {
        channel.close()
        throw error
      }
      session.viewOnly = viewOnly
      session.scaleViewport = true
      const connected = () => { rfb.current = session; setStatus('') }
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
      {softKeyboard && !viewOnly && <VncKeyboard disabled={Boolean(status)} sendKey={(key) => rfb.current?.sendKey(key)} />}
      {status && <p role="status" className="px-4 py-2 text-sm text-muted-foreground">{status}</p>}
      <div ref={host} aria-label="云电脑画面" data-vnc-takeover={!viewOnly || undefined} className="min-h-0 flex-1 overflow-hidden bg-(--screen-background)" />
    </>
  )
}
