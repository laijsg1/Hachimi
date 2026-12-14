import { useEffect, useImperativeHandle, useRef, useState } from 'react'

import type { RefObject } from 'react'
import type RFBType from '@novnc/novnc'
import type { RfbRawChannel } from '@novnc/novnc'
import { useI18n } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { scheduleKeyboardFocusRestore, VncKeyboard } from './VncKeyboard.tsx'

type RfbSession = RFBType & {
  focusOnClick?: boolean
  // noVNC 1.7 throttles pointer moves. This resets its button mask and drains the
  // pending move while viewOnly still suppresses transmission.
  _handleMouseButton(x: number, y: number, mask: number): void
}
export type VncCutoverHandle = { pauseAndSendCutover(cutoverSeq: number): boolean; resumeInput(): void }
export type VncQualityPreset = 'fluid' | 'sharp'

export function vncQualityLevels(preset: VncQualityPreset, mobile: boolean) {
  if (preset === 'sharp') return { qualityLevel: 7, compressionLevel: 3 }
  return mobile ? { qualityLevel: 4, compressionLevel: 6 } : { qualityLevel: 5, compressionLevel: 5 }
}

const requiredRfbChannelProps = [
  'send', 'close', 'binaryType', 'onerror', 'onmessage', 'onopen', 'onclose', 'protocol', 'readyState',
] as const

export function toRfbChannel(channel: WebSocket): WebSocket | RfbRawChannel {
  const proto = Object.getPrototypeOf(channel) as object | null
  const visible = new Set<string>([
    ...Object.keys(channel),
    ...(proto ? Object.getOwnPropertyNames(proto) : []),
  ])
  if (requiredRfbChannelProps.every((prop) => visible.has(prop))) {
    return channel
  }
  return {
    send(data) { channel.send(data) },
    close(code, reason) { channel.close(code, reason) },
    get binaryType() { return channel.binaryType },
    set binaryType(value) { channel.binaryType = value },
    get onerror() { return channel.onerror },
    set onerror(value) { channel.onerror = value },
    get onmessage() { return channel.onmessage },
    set onmessage(value) { channel.onmessage = value },
    get onopen() { return channel.onopen },
    set onopen(value) { channel.onopen = value },
    get onclose() { return channel.onclose },
    set onclose(value) { channel.onclose = value },
    get protocol() { return channel.protocol },
    get readyState() { return channel.readyState },
  }
}

export function VncCanvas({
  url, viewOnly, inputLocked = false, softKeyboard, cutoverRef, qualityLevel = 5, compressionLevel = 5,
}: {
  url: string
  viewOnly: boolean
  inputLocked?: boolean
  softKeyboard: boolean
  cutoverRef?: RefObject<VncCutoverHandle | null>
  qualityLevel?: number
  compressionLevel?: number
}) {
  const { t } = useI18n()
  const rfb = useRef<RfbSession>(null)
  const channelRef = useRef<WebSocket>(null)
  const inputGeneration = useRef(0)
  const inputPaused = useRef(false)
  const inputLockedRef = useRef(inputLocked)
  inputLockedRef.current = inputLocked
  const [paused, setPaused] = useState(false)
  const host = useRef<HTMLDivElement>(null)
  const keyboardInput = useRef<HTMLTextAreaElement>(null)
  const keyboardOpenRef = useRef(false)
  const qualityRef = useRef({ qualityLevel, compressionLevel })
  qualityRef.current = { qualityLevel, compressionLevel }
  const [keyboardOpen, setKeyboardOpen] = useState(false)
  const [status, setStatus] = useState<MessageKey | null>('desktop.vnc.connecting')

  useImperativeHandle(cutoverRef, () => ({
    pauseAndSendCutover(cutoverSeq) {
      inputPaused.current = true
      if (rfb.current) {
        rfb.current.viewOnly = true
        rfb.current._handleMouseButton(0, 0, 0)
      }
      inputGeneration.current++
      keyboardOpenRef.current = false
      keyboardInput.current?.blur()
      setKeyboardOpen(false)
      setPaused(true)
      const channel = channelRef.current
      if (channel?.readyState !== WebSocket.OPEN) return false
      channel.send(JSON.stringify({ type: 'hachimi.cutover', cutoverSeq }))
      return true
    },
    resumeInput() {
      if (!viewOnly && rfb.current) {
        rfb.current._handleMouseButton(0, 0, 0)
        rfb.current.viewOnly = false
      }
      inputPaused.current = false
      setPaused(false)
    },
  }), [viewOnly])

  useEffect(() => {
    if (!rfb.current) return
    rfb.current.qualityLevel = qualityLevel
    rfb.current.compressionLevel = compressionLevel
  }, [qualityLevel, compressionLevel])

  useEffect(() => {
    if (!inputLocked) return
    inputGeneration.current++
    keyboardOpenRef.current = false
    setKeyboardOpen(false)
    keyboardInput.current?.blur()
  }, [inputLocked])

  useEffect(() => {
    const active = softKeyboard && !paused && !inputLocked && !viewOnly && !status && keyboardOpen
    keyboardOpenRef.current = active
    if (rfb.current) rfb.current.focusOnClick = !active
    if (viewOnly || !softKeyboard || inputLocked || status) setKeyboardOpen(false)
  }, [softKeyboard, viewOnly, inputLocked, status, keyboardOpen, paused])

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
        session = new RFB(target, toRfbChannel(channel), { shared: true }) as RfbSession
      } catch (error) {
        try {
          if (channel.readyState === WebSocket.CONNECTING || channel.readyState === WebSocket.OPEN) {
            channel.close()
          }
        } catch {
          // ignore close failures during constructor rollback
        }
        throw error
      }
      channelRef.current = channel
      rfb.current = session
      session.viewOnly = viewOnly || inputPaused.current
      session.scaleViewport = true
      session.qualityLevel = qualityRef.current.qualityLevel
      session.compressionLevel = qualityRef.current.compressionLevel
      const connected = () => {
        session.qualityLevel = qualityRef.current.qualityLevel
        session.compressionLevel = qualityRef.current.compressionLevel
        session.focusOnClick = !keyboardOpenRef.current
        setStatus(null)
      }
      let disconnected = false
      const closed = () => {
        disconnected = true
        channelRef.current = null
        rfb.current = null
        setStatus('desktop.vnc.disconnected')
      }
      session.addEventListener('connect', connected)
      session.addEventListener('disconnect', closed)
      disconnect = () => {
        session.removeEventListener('connect', connected)
        session.removeEventListener('disconnect', closed)
        if (!disconnected) session.disconnect()
      }
    }).catch(() => { if (!disposed) setStatus('desktop.vnc.connectFailed') })

    return () => {
      disposed = true
      channelRef.current = null
      rfb.current = null
      disconnect?.()
    }
  }, [url, viewOnly])

  const generation = inputGeneration.current
  return (
    <>
      {softKeyboard && !viewOnly && (
        <VncKeyboard
          key={generation}
          disabled={paused || inputLocked || Boolean(status)}
          open={keyboardOpen}
          onOpenChange={setKeyboardOpen}
          inputRef={keyboardInput}
          sendKey={(key) => {
            if (generation === inputGeneration.current && !inputLockedRef.current && !rfb.current?.viewOnly) rfb.current?.sendKey(key)
          }}
        />
      )}
      {status && <p role="status" className="px-4 py-2 text-sm text-muted-foreground">{t(status)}</p>}
      <div ref={host} aria-label={t('desktop.vnc.screenAria')} data-vnc-takeover={!viewOnly || undefined} className="min-h-0 flex-1 overflow-hidden bg-(--screen-background)" />
    </>
  )
}
