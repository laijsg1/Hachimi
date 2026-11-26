import { useEffect, useRef, useState } from 'react'
import type { DesktopMode } from '@hachimi/protocol'
import type { Connection } from '../storage.ts'
import { openDesktop, releaseDesktop } from './desktop-connection.ts'
import { GatewayError } from './gateway-api.ts'

export function useDesktopScreen(connection: Connection, enabled: boolean) {
  const [opened, setOpened] = useState(false)
  const [screen, setScreen] = useState<{ url: string; mode: DesktopMode }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const lifetime = useRef<AbortController>(null)
  const admission = useRef<Promise<void> | undefined>(undefined)
  const ownsControl = useRef(false)
  const { serverUrl, bearerToken } = connection

  useEffect(() => {
    const life = new AbortController()
    lifetime.current = life
    return () => {
      life.abort()
      void Promise.resolve(admission.current).then(async () => {
        if (!ownsControl.current) return
        ownsControl.current = false
        await releaseDesktop({ serverUrl, bearerToken })
      }).catch(() => undefined)
    }
  }, [enabled, serverUrl, bearerToken])

  function change(mode?: DesktopMode) {
    const signal = lifetime.current?.signal
    if (admission.current || !signal || signal.aborted || !enabled) return
    setBusy(true)
    setError('')
    admission.current = Promise.resolve().then(async () => {
      if (ownsControl.current) {
        await releaseDesktop(connection)
        ownsControl.current = false
      }
      if (signal.aborted) return
      if (!mode) {
        setOpened(false)
        setScreen(undefined)
        return
      }
      setOpened(true)
      if (screen?.mode !== 'view') setScreen(undefined)
      try {
        const url = await openDesktop(connection, mode)
        ownsControl.current = mode === 'takeover'
        if (!signal.aborted) setScreen({ url, mode })
      } catch (failure) {
        if (mode === 'takeover' && !(failure instanceof GatewayError && failure.status === 409)) {
          await releaseDesktop(connection).catch(() => undefined)
        }
        throw failure
      }
    }).catch((failure: unknown) => {
      if (signal.aborted) return
      setError(failure instanceof GatewayError && failure.status === 409
        ? '云电脑正由其他设备或任务控制' : '云电脑请求失败，请重试')
    }).finally(() => {
      admission.current = undefined
      if (!signal.aborted) setBusy(false)
    })
  }

  return {
    opened, screen, busy, error, change,
    toggle: () => change(opened ? undefined : 'view'),
    release: () => change('view'),
    close: () => change(),
  }
}
