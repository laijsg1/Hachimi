import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'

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
export type VncCutoverHandle = {
  pauseAndSendCutover(cutoverSeq: number): boolean
  resumeInput(): void
  disconnect(): void
  disconnectIfConnecting(): boolean
}
type ActiveVncConnection = {
  gen: number
  key: string
  connected: boolean
  disposed: boolean
  teardown(): void
}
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
  const connectionGenRef = useRef(0)
  const activeConnectionRef = useRef<ActiveVncConnection | null>(null)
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
  const sessionKey = `${url}\0${String(viewOnly)}`
  const [statusState, setStatusState] = useState<{ key: string; value: MessageKey | null }>({
    key: sessionKey,
    value: 'desktop.vnc.connecting',
  })
  const status = statusState.key === sessionKey ? statusState.value : 'desktop.vnc.connecting'

  useLayoutEffect(() => {
    const target = host.current
    if (!target) return
    const gen = ++connectionGenRef.current
    let session: RfbSession | null = null
    let sessionChannel: WebSocket | null = null
    let onConnect: (() => void) | null = null
    let onDisconnect: (() => void) | null = null
    let sessionDisconnected = false

    const conn: ActiveVncConnection = {
      gen,
      key: sessionKey,
      connected: false,
      disposed: false,
      teardown() {
        if (conn.disposed) return
        conn.disposed = true
        if (activeConnectionRef.current === conn) activeConnectionRef.current = null
        if (sessionChannel && channelRef.current === sessionChannel) channelRef.current = null
        if (session && rfb.current === session) rfb.current = null
        if (session) {
          if (onConnect) session.removeEventListener('connect', onConnect)
          if (onDisconnect) session.removeEventListener('disconnect', onDisconnect)
          if (!sessionDisconnected) {
            sessionDisconnected = true
            session.disconnect()
          }
        }
      },
    }
    activeConnectionRef.current = conn

    void import('@novnc/novnc').then(({ default: RFB }) => {
      if (conn.disposed || connectionGenRef.current !== gen) return
      const channel = new WebSocket(url)
      let created: RfbSession
      try {
        created = new RFB(target, toRfbChannel(channel), { shared: true }) as RfbSession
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
      if (conn.disposed || connectionGenRef.current !== gen) {
        created.disconnect()
        return
      }
      session = created
      sessionChannel = channel
      channelRef.current = channel
      rfb.current = created
      created.viewOnly = viewOnly || inputPaused.current
      created.scaleViewport = true
      created.qualityLevel = qualityRef.current.qualityLevel
      created.compressionLevel = qualityRef.current.compressionLevel
      onConnect = () => {
        if (conn.disposed || connectionGenRef.current !== gen) return
        conn.connected = true
        created.qualityLevel = qualityRef.current.qualityLevel
        created.compressionLevel = qualityRef.current.compressionLevel
        created.focusOnClick = !keyboardOpenRef.current
        setStatusState({ key: conn.key, value: null })
      }
      onDisconnect = () => {
        sessionDisconnected = true
        if (conn.disposed || connectionGenRef.current !== gen) return
        conn.disposed = true
        if (activeConnectionRef.current === conn) activeConnectionRef.current = null
        if (channelRef.current === channel) channelRef.current = null
        if (rfb.current === created) rfb.current = null
        setStatusState({ key: conn.key, value: 'desktop.vnc.disconnected' })
      }
      created.addEventListener('connect', onConnect)
      created.addEventListener('disconnect', onDisconnect)
    }).catch(() => {
      if (!conn.disposed && connectionGenRef.current === gen) {
        conn.disposed = true
        if (activeConnectionRef.current === conn) activeConnectionRef.current = null
        setStatusState({ key: conn.key, value: 'desktop.vnc.connectFailed' })
      }
    })

    return () => {
      conn.teardown()
    }
  }, [url, viewOnly, sessionKey])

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
    disconnect() {
      const active = activeConnectionRef.current
      if (!active) return
      active.teardown()
      setStatusState({ key: active.key, value: 'desktop.vnc.disconnected' })
    },
    disconnectIfConnecting() {
      const active = activeConnectionRef.current
      if (!active || active.connected) return false
      active.teardown()
      setStatusState({ key: active.key, value: 'desktop.vnc.disconnected' })
      return true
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
