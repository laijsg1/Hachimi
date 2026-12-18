import { useEffect, useState } from 'react'
import type { CommandWait, CommandWaitAction } from '@hachimi/protocol'
import type { ScopedConnection } from '../storage.ts'
import { createGatewayApi } from './gateway-api.ts'

export function useRemainingSeconds(until: number) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  return Math.max(0, Math.ceil((until - now) / 1000))
}

export function useCommandWaits(connection: ScopedConnection, revision: string | undefined, active: number) {
  const { serverUrl, bearerToken, onUnauthorized, signal } = connection
  const [waits, setWaits] = useState<CommandWait[]>([])
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const scope = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
    const api = createGatewayApi(serverUrl, bearerToken, scope, onUnauthorized)
    let timer: ReturnType<typeof setTimeout>
    async function read() {
      try {
        const items = await api.commandWaits()
        if (scope.aborted) return
        setWaits(items)
        if (!items.length) return
      } catch {
        if (scope.aborted || !waits.length) return
      }
      timer = setTimeout(() => void read(), 4000)
    }
    void read()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [serverUrl, bearerToken, signal, onUnauthorized, revision, active, refresh, waits.length])
  async function act({ id, sessionId }: CommandWait, action: CommandWaitAction['action']) {
    setBusy(true)
    setFailed(false)
    try {
      await createGatewayApi(serverUrl, bearerToken, signal ?? new AbortController().signal, onUnauthorized)
        .resolveCommandWait({ id, sessionId, action })
    } catch { setFailed(true) }
    finally { setRefresh(x => x + 1); setBusy(false) }
  }
  return { waits, busy, failed, act }
}
