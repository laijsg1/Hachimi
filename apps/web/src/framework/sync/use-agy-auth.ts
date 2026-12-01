import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import type { AgyAuthMode } from '@hachimi/protocol'
import type { ScopedConnection } from '../storage.ts'
import { createAgyAuthApi } from './agy-auth-api.ts'
import type { AgyAuthStatus } from './agy-auth-api.ts'
import { forgetAgyUsage } from './agy-usage-api.ts'
import { conversationStore } from './conversation-store.ts'
import { GatewayError } from './gateway-transport.ts'

const activePhases = new Set(['starting', 'awaiting_browser', 'awaiting_code', 'verifying'])
const initial = { status: null as AgyAuthStatus | null, loading: false, error: null as string | null, actionPending: false }
type API = ReturnType<typeof createAgyAuthApi>
type AttemptResult = Awaited<ReturnType<API['startLogin']>>

function actionError(error: unknown) {
  if (error instanceof GatewayError) {
    if (error.status === 403) return '当前设备没有管理 Antigravity 登录的权限'
    if (error.status === 409) return 'Antigravity 正忙，请稍后重试'
    if (error.status === 400) return '登录信息无效，请检查授权码后重试'
  }
  return '无法完成 Antigravity 登录操作'
}

export function createAgyAuthState(connection: ScopedConnection, onAuthChange: () => void) {
  let state = initial
  let session: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let account: 'signed_in' | 'signed_out' | undefined
  let phase: string | undefined
  let reading: Promise<void> | undefined
  const listeners = new Set<() => void>()

  function update(change: Partial<typeof initial>) {
    state = { ...state, ...change }
    for (const listener of listeners) listener()
  }

  function apply(status: AgyAuthStatus) {
    phase = status.attempt?.phase
    const next = status.state
    if (next === 'signed_out' || status.busy) forgetAgyUsage(connection)
    const known = next === 'signed_in' || next === 'signed_out'
    const changed = known && account !== undefined && account !== next
    if (known) account = next
    update({ status, error: null })
    if (changed) onAuthChange()
  }

  function schedule() {
    clearTimeout(timer)
    if (session && !session.signal.aborted && (state.status?.busy || (phase && activePhases.has(phase)))) {
      timer = setTimeout(() => { void refresh(true) }, 1500)
    }
  }

  async function refresh(poll = false) {
    const signal = session?.signal
    if (!signal || signal.aborted || reading || state.actionPending) return
    clearTimeout(timer)
    update({ loading: !poll, error: null })
    const pending = statusRequest(signal)
    reading = pending
    await pending
    if (!signal.aborted && reading === pending) {
      reading = undefined
      update({ loading: false })
      schedule()
    }
  }

  async function statusRequest(signal: AbortSignal) {
    try {
      const status = await createAgyAuthApi(connection, signal).status()
      if (!signal.aborted) apply(status)
    } catch {
      if (!signal.aborted) update({ error: '无法读取 Antigravity 登录状态' })
    }
  }

  async function perform<T extends AttemptResult | void>(command: (api: API) => Promise<T>) {
    const signal = session?.signal
    if (!signal || signal.aborted || state.actionPending) return
    clearTimeout(timer)
    update({ actionPending: true, error: null })
    try {
      await reading
      if (signal.aborted) return
      const result = await command(createAgyAuthApi(connection, signal))
      if (signal.aborted) return
      if (result) {
        const { attemptId, mode, phase: next, expiresAtMs, authorizationUrl } = result
        phase = next
        forgetAgyUsage(connection)
        if (state.status) update({ status: { ...state.status, attempt: { id: attemptId, mode, phase: next, expiresAtMs, authorizationUrl } } })
      } else phase = undefined
      if (!result || !activePhases.has(result.phase)) await statusRequest(signal)
      if (!signal.aborted) return result
    } catch (error) {
      if (!signal.aborted) update({ error: actionError(error) })
    } finally {
      if (!signal.aborted) {
        update({ actionPending: false })
        schedule()
      }
    }
  }

  return {
    activate() {
      const controller = new AbortController()
      session = controller
      account = undefined
      phase = undefined
      reading = undefined
      state = initial
      const stop = () => {
        clearTimeout(timer)
        controller.abort()
        if (session === controller) session = undefined
      }
      connection.signal?.addEventListener('abort', stop, { once: true, signal: controller.signal })
      if (connection.signal?.aborted) stop()
      else void refresh()
      return stop
    },
    reset() {
      clearTimeout(timer)
      session?.abort()
      session = undefined
      account = undefined
      phase = undefined
      reading = undefined
      update(initial)
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    snapshot: () => state,
    refresh: () => refresh(),
    startLogin: (mode: AgyAuthMode) => perform((api) => api.startLogin(mode)),
    completeLogin: (attemptId: string, code: string) => perform((api) => api.completeLogin(attemptId, code)),
    cancelLogin: (attemptId: string) => perform((api) => api.cancelLogin(attemptId)),
    logout: () => perform((api) => api.logout()),
  }
}

export function useAgyAuth({ serverUrl, bearerToken, signal, onUnauthorized }: ScopedConnection, connected: boolean, onAuthChange = conversationStore.refreshAfterAgyAuth) {
  const notify = useRef(onAuthChange)
  useEffect(() => { notify.current = onAuthChange }, [onAuthChange])
  const bridge = useMemo(
    () => createAgyAuthState({ serverUrl, bearerToken, signal, onUnauthorized }, () => notify.current()),
    [serverUrl, bearerToken, signal, onUnauthorized],
  )
  useEffect(() => {
    if (!connected) {
      bridge.reset()
      return
    }
    return bridge.activate()
  }, [bridge, connected])
  return {
    ...useSyncExternalStore(bridge.subscribe, bridge.snapshot, bridge.snapshot),
    refresh: bridge.refresh, startLogin: bridge.startLogin, completeLogin: bridge.completeLogin,
    cancelLogin: bridge.cancelLogin, logout: bridge.logout,
  }
}
