import { useEffect, useRef, useState } from 'react'
import type { DesktopMode, DesktopView, DesktopViewsResponse } from '@hachimi/protocol'
import type { VncCutoverHandle } from '../components/VncCanvas.tsx'
import type { Connection } from '../storage.ts'
import { fetchDesktopViews, focusDesktopView, openDesktopV2, releaseDesktop } from './desktop-connection.ts'
import { InvalidateSync } from './invalidate-sync.ts'
import { GatewayError } from './gateway-api.ts'

type Screen = Awaited<ReturnType<typeof openDesktopV2>>
type Lifetime = { active: boolean; busy: boolean; leaseId?: number }

function targetOf(view: DesktopView) {
  return { scopeId: view.scopeId, expectedOwnerId: view.ownerId, expectedIncarnation: view.incarnation }
}

export function useDesktopScreen(connection: Connection, enabled: boolean, desktopUpdates: number) {
  const [opened, setOpened] = useState(false)
  const [screen, setScreen] = useState<Screen>()
  const [snapshot, setSnapshot] = useState<DesktopViewsResponse>()
  const [focus, setFocus] = useState<{ scopeId: string; revision: number }>()
  const [switchingScopeId, setSwitching] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [viewsError, setViewsError] = useState('')
  const viewSync = useRef<InvalidateSync>(null)
  const lifetime = useRef<Lifetime>(null)
  const cutoverRef = useRef<VncCutoverHandle>(null)
  const sequence = useRef(0)
  const { serverUrl, bearerToken } = connection

  useEffect(() => {
    const life: Lifetime = { active: enabled, busy: false }
    lifetime.current = life
    setOpened(false)
    setScreen(undefined)
    setSnapshot(undefined)
    setFocus(undefined)
    setSwitching(undefined)
    setBusy(false)
    setError('')
    setViewsError('')
    return () => {
      life.active = false
      if (life.leaseId !== undefined) {
        void releaseDesktop({ serverUrl, bearerToken }, life.leaseId).catch(() => undefined)
      }
    }
  }, [enabled, serverUrl, bearerToken])

  useEffect(() => {
    if (!opened || !enabled) return
    const request = new AbortController()
    const sync = new InvalidateSync(async () => {
      const views = await fetchDesktopViews({ serverUrl, bearerToken }, request.signal)
      if (request.signal.aborted) return
      setSnapshot(views)
      setViewsError('')
    }, request.signal, () => setViewsError('无法获取浏览器窗口，请重新打开云电脑'))
    viewSync.current = sync
    sync.invalidate()
    return () => {
      request.abort()
      viewSync.current = null
    }
  }, [opened, enabled, serverUrl, bearerToken])

  useEffect(() => { viewSync.current?.invalidate() }, [desktopUpdates])

  function begin() {
    const life = lifetime.current
    if (!life?.active || life.busy) return
    life.busy = true
    setBusy(true)
    setError('')
    return life
  }

  function finish(life: Lifetime) {
    life.busy = false
    if (life.active) {
      setSwitching(undefined)
      setBusy(false)
    }
  }

  async function change(mode?: DesktopMode, target?: DesktopView) {
    const life = begin()
    if (!life) return
    if (target) setSwitching(target.scopeId)
    try {
      if (life.leaseId !== undefined) {
        try {
          await releaseDesktop(connection, life.leaseId)
        } catch (failure) {
          // A conflicting owner means this canvas has already lost its lease.
          if (!(failure instanceof GatewayError && failure.status === 409)) throw failure
        }
        life.leaseId = undefined
        if (!life.active) return
        setScreen(undefined)
      }
      if (!life.active) return
      setOpened(Boolean(mode))
      setFocus(undefined)
      if (!mode) {
        setScreen(undefined)
        setSnapshot(undefined)
        setViewsError('')
        return
      }
      const next = await openDesktopV2(connection, mode, target && targetOf(target))
      if (!life.active) {
        if (next.leaseId !== undefined) await releaseDesktop(connection, next.leaseId)
        return
      }
      life.leaseId = next.leaseId
      setScreen(next)
      if (mode === 'takeover') setFocus(next)
      return true
    } catch (failure) {
      if (life.active) {
        setError(failure instanceof GatewayError && failure.status === 409
          ? target ? '无法接管此窗口，请检查窗口或控制权是否已变更' : '云电脑正由其他设备或任务控制'
          : '云电脑请求失败，请重试')
        viewSync.current?.invalidate()
      }
    } finally {
      finish(life)
    }
  }

  async function focusView(view: DesktopView) {
    if (screen?.mode !== 'takeover' || screen.leaseId === undefined) return change('takeover', view)
    const life = begin()
    if (!life) return
    const canvas = cutoverRef.current
    const cutoverSeq = ++sequence.current
    setSwitching(view.scopeId)
    try {
      if (!canvas?.pauseAndSendCutover(cutoverSeq)) {
        setError('画面尚未连接，请等待连接或重新接管')
        return
      }
      const result = await focusDesktopView(connection, { leaseId: screen.leaseId, ...targetOf(view), cutoverSeq })
      if (!life.active || canvas !== cutoverRef.current) return
      setFocus(result)
      canvas.resumeInput()
      return
    } catch {
      viewSync.current?.invalidate()
    } finally {
      finish(life)
    }
    // The gateway may already have released the lease after the WS marker.
    if (life.active && life.leaseId === screen.leaseId && await change('view') && life.active) {
      setError('窗口切换未完成，已返回只读查看。请重新选择窗口')
    }
  }

  const focusedScopeId = focus && (!snapshot || focus.revision > snapshot.revision)
    ? focus.scopeId : snapshot?.focusedScopeId ?? 'main'
  return {
    opened, screen, busy, error: error || viewsError, change, focusView, cutoverRef,
    views: snapshot?.views ?? [], focusedScopeId, switchingScopeId, cdpConnected: snapshot?.cdpConnected,
    leaseId: screen?.leaseId,
    toggle: () => change(opened ? undefined : 'view'),
    release: () => change('view'),
    close: () => change(),
  }
}
