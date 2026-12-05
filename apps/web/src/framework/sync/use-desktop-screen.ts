import { useEffect, useRef, useState } from 'react'
import type { DesktopMode, DesktopTakeoverWait, DesktopView, DesktopViewsResponse } from '@hachimi/protocol'
import type { VncCutoverHandle } from '../components/VncCanvas.tsx'
import type { Connection } from '../storage.ts'
import {
  cancelDesktopWait, fetchDesktopViews, fetchDesktopWaits, focusDesktopView,
  openDesktopV2, releaseDesktop, resumeDesktop,
} from './desktop-connection.ts'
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
  const [waits, setWaits] = useState<DesktopTakeoverWait[]>([])
  const [focus, setFocus] = useState<{ scopeId: string; revision: number }>()
  const [switchingScopeId, setSwitching] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [viewsError, setViewsError] = useState('')
  const viewSync = useRef<InvalidateSync>(null)
  const waitSync = useRef<InvalidateSync>(null)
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
    setWaits([])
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
    if (!enabled) return
    const request = new AbortController()
    const sync = new InvalidateSync(async () => {
      try {
        const res = await fetchDesktopWaits({ serverUrl, bearerToken }, request.signal)
        if (request.signal.aborted) return
        setWaits(res.waits)
      } catch (failure) {
        if (request.signal.aborted) return
        if (failure instanceof GatewayError && failure.status === 404) {
          setWaits([])
          return
        }
        throw failure
      }
    }, request.signal, () => undefined)
    waitSync.current = sync
    sync.invalidate()
    return () => {
      request.abort()
      waitSync.current = null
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
    waitSync.current?.invalidate()
    return () => {
      request.abort()
      viewSync.current = null
    }
  }, [opened, enabled, serverUrl, bearerToken])

  useEffect(() => {
    viewSync.current?.invalidate()
    waitSync.current?.invalidate()
  }, [desktopUpdates])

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
      let resolvedTarget = target
      if (mode === 'takeover' && !resolvedTarget && waits.length > 0) {
        const candidateViews = snapshot?.views
          ?? (await fetchDesktopViews(connection).then((res) => {
            if (life.active) setSnapshot(res)
            return res.views
          }, () => undefined))
        resolvedTarget = candidateViews?.find((view) => view.scopeId === waits[0]!.scopeId && view.windowAlive)
        if (resolvedTarget) setSwitching(resolvedTarget.scopeId)
      }
      const next = await openDesktopV2(connection, mode, resolvedTarget && targetOf(resolvedTarget))
      if (!life.active) {
        if (next.leaseId !== undefined) await releaseDesktop(connection, next.leaseId)
        return
      }
      life.leaseId = next.leaseId
      setScreen(next)
      if (mode === 'takeover') setFocus(next)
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
    } catch {
      if (life.active) {
        setError('切换未完成，输入已暂停。请重新选择窗口或交还控制')
        viewSync.current?.invalidate()
      }
    } finally {
      finish(life)
    }
  }

  async function resumeWait(wait: DesktopTakeoverWait) {
    const life = begin()
    if (!life) return
    try {
      await resumeDesktop(connection, { waitId: wait.id, scopeId: wait.scopeId })
      if (!life.active) return
      setWaits((current) => current.filter((item) => item.id !== wait.id))
      waitSync.current?.invalidate()
      viewSync.current?.invalidate()
    } catch (failure) {
      if (life.active) {
        setError(failure instanceof GatewayError && failure.status === 409
          ? '无法继续任务：请先交还控制权或检查窗口状态'
          : '继续执行任务失败，请重试')
        waitSync.current?.invalidate()
        viewSync.current?.invalidate()
      }
    } finally {
      finish(life)
    }
  }

  async function cancelWait(wait: DesktopTakeoverWait) {
    const life = begin()
    if (!life) return
    try {
      await cancelDesktopWait(connection, wait.id)
      if (!life.active) return
      setWaits((current) => current.filter((item) => item.id !== wait.id))
      waitSync.current?.invalidate()
    } catch {
      if (life.active) {
        setError('忽略接管提示失败，请重试')
        waitSync.current?.invalidate()
      }
    } finally {
      finish(life)
    }
  }

  async function releaseAndResume(waitId: string) {
    const life = begin()
    if (!life) return
    if (life.leaseId === undefined) {
      finish(life)
      return change('view')
    }
    try {
      await releaseDesktop(connection, life.leaseId, waitId)
      life.leaseId = undefined
      if (!life.active) return
      setWaits((current) => current.filter((item) => item.id !== waitId))
      setScreen(undefined)
      setOpened(true)
      setFocus(undefined)
      waitSync.current?.invalidate()
      viewSync.current?.invalidate()
      const next = await openDesktopV2(connection, 'view')
      if (!life.active) return
      setScreen(next)
    } catch (failure) {
      if (life.active) {
        if (failure instanceof GatewayError && failure.status === 503 && failure.code === 'desktop_unfence_failed') {
          setError('云电脑交还控制失败，请重试')
        } else {
          life.leaseId = undefined
          setScreen(undefined)
          setFocus(undefined)
          setError(failure instanceof GatewayError && failure.status === 503
            ? '控制权已交还，但自动恢复暂不可用，请稍后点击「继续执行」'
            : failure instanceof GatewayError && failure.status === 409
              ? '无法自动恢复任务，请检查窗口状态后重试'
              : '交还控制并继续失败，请重试')
          const next = await openDesktopV2(connection, 'view').catch(() => undefined)
          if (life.active && next) setScreen(next)
        }
        waitSync.current?.invalidate()
        viewSync.current?.invalidate()
      }
    } finally {
      finish(life)
    }
  }

  const focusedScopeId = focus && (!snapshot || focus.revision > snapshot.revision)
    ? focus.scopeId : snapshot?.focusedScopeId ?? 'main'
  return {
    opened, screen, busy, error: error || viewsError, change, focusView, cutoverRef,
    views: snapshot?.views ?? [], waits, focusedScopeId, switchingScopeId, cdpConnected: snapshot?.cdpConnected,
    leaseId: screen?.leaseId,
    toggle: () => change(opened ? undefined : 'view'),
    release: () => change('view'),
    releaseAndResume,
    resumeWait,
    cancelWait,
    close: () => change(),
  }
}
