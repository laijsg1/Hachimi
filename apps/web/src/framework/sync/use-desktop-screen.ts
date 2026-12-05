import { useEffect, useRef, useState } from 'react'
import type {
  DesktopCapabilities, DesktopMode, DesktopTakeoverWait, DesktopTicketRequest, DesktopView, DesktopViewsResponse,
} from '@hachimi/protocol'
import type { VncCutoverHandle } from '../components/VncCanvas.tsx'
import type { Connection } from '../storage.ts'
import {
  cancelDesktopWait, fetchDesktopCapabilities, fetchDesktopViews, fetchDesktopWaits, focusDesktopView,
  openDesktopV2, releaseDesktop, resumeDesktop, switchBrowserMode as switchBrowserModeApi,
} from './desktop-connection.ts'
import { InvalidateSync } from './invalidate-sync.ts'
import { GatewayError } from './gateway-api.ts'

type Screen = Awaited<ReturnType<typeof openDesktopV2>>
type DesktopTarget = Pick<DesktopTicketRequest, 'scopeId' | 'expectedOwnerId' | 'expectedIncarnation'>
type Lifetime = { active: boolean; busy: boolean; leaseId?: number }

const defaultCapabilities: DesktopCapabilities = {
  transport: 'vnc',
  nativeWindowSupported: false,
  browserMode: 'external',
}

function targetOf(view: DesktopView) {
  return { scopeId: view.scopeId, expectedOwnerId: view.ownerId, expectedIncarnation: view.incarnation }
}

function toTarget(target?: DesktopView | DesktopTarget): DesktopTarget | undefined {
  if (!target) return undefined
  if ('ownerId' in target) return targetOf(target)
  return target
}

export function useDesktopScreen(connection: Connection, enabled: boolean, desktopUpdates: number) {
  const [opened, setOpened] = useState(false)
  const [screen, setScreen] = useState<Screen>()
  const [snapshot, setSnapshot] = useState<DesktopViewsResponse>()
  const [capabilities, setCapabilities] = useState<DesktopCapabilities>(defaultCapabilities)
  const [waits, setWaits] = useState<DesktopTakeoverWait[]>([])
  const [focus, setFocus] = useState<{ scopeId: string; revision: number }>()
  const [watchedScopeId, setWatchedScopeId] = useState('main')
  const [switchingScopeId, setSwitching] = useState<string>()
  const [modeSwitching, setModeSwitching] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [viewsError, setViewsError] = useState('')
  const viewSync = useRef<InvalidateSync>(null)
  const capSync = useRef<InvalidateSync>(null)
  const capabilitiesRef = useRef<DesktopCapabilities>(defaultCapabilities)
  const waitSync = useRef<InvalidateSync>(null)
  const lifetime = useRef<Lifetime>(null)
  const cutoverRef = useRef<VncCutoverHandle>(null)
  const sequence = useRef(0)
  const { serverUrl, bearerToken } = connection

  useEffect(() => {
    const life: Lifetime = { active: enabled, busy: false }
    lifetime.current = life
    capabilitiesRef.current = defaultCapabilities
    setOpened(false)
    setScreen(undefined)
    setSnapshot(undefined)
    setCapabilities(defaultCapabilities)
    setWaits([])
    setFocus(undefined)
    setWatchedScopeId('main')
    setSwitching(undefined)
    setModeSwitching(false)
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
    const cap = new InvalidateSync(async () => {
      const next = await fetchDesktopCapabilities({ serverUrl, bearerToken }, request.signal)
      if (request.signal.aborted) return
      capabilitiesRef.current = next
      setCapabilities(next)
    }, request.signal, () => {
      if (request.signal.aborted) return
      capabilitiesRef.current = defaultCapabilities
      setCapabilities(defaultCapabilities)
    })
    const wait = new InvalidateSync(async () => {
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
    capSync.current = cap
    waitSync.current = wait
    cap.invalidate()
    wait.invalidate()
    return () => {
      request.abort()
      capSync.current = null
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
    }, request.signal, () => setViewsError('无法获取浏览器窗口，请重新打开' + (capabilitiesRef.current.transport === 'screencast' ? '内置浏览器' : '云电脑')))
    viewSync.current = sync
    sync.invalidate()
    capSync.current?.invalidate()
    waitSync.current?.invalidate()
    return () => {
      request.abort()
      viewSync.current = null
    }
  }, [opened, enabled, serverUrl, bearerToken])

  useEffect(() => {
    viewSync.current?.invalidate()
    capSync.current?.invalidate()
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

  async function change(mode?: DesktopMode, target?: DesktopView | DesktopTarget) {
    const life = begin()
    if (!life) return
    const resolvedTarget = toTarget(target)
    if (resolvedTarget?.scopeId) setSwitching(resolvedTarget.scopeId)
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
        setWatchedScopeId('main')
        setViewsError('')
        return
      }
      let finalTarget = resolvedTarget
      if (mode === 'takeover' && !finalTarget && waits.length > 0) {
        const candidateViews = snapshot?.views
          ?? (await fetchDesktopViews(connection).then((res) => {
            if (life.active) setSnapshot(res)
            return res.views
          }, () => undefined))
        const matchedWaitView = candidateViews?.find((view) => view.scopeId === waits[0]!.scopeId && view.windowAlive)
        if (matchedWaitView) {
          finalTarget = targetOf(matchedWaitView)
          setSwitching(matchedWaitView.scopeId)
        }
      }
      const next = await openDesktopV2(connection, mode, finalTarget, capabilitiesRef.current.transport)
      if (!life.active) {
        if (next.leaseId !== undefined) await releaseDesktop(connection, next.leaseId)
        return
      }
      life.leaseId = next.leaseId
      setScreen(next)
      setWatchedScopeId(next.scopeId)
      if (mode === 'takeover') setFocus(next)
      return true
    } catch (failure) {
      if (life.active) {
        const label = capabilitiesRef.current.transport === 'screencast' ? '内置浏览器' : '云电脑'
        setError(failure instanceof GatewayError && failure.status === 409
          ? resolvedTarget ? '无法接管此窗口，请检查窗口或控制权是否已变更' : label + '正由其他设备或任务控制'
          : label + '请求失败，请重试')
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

  async function selectView(view: DesktopView) {
    if (capabilitiesRef.current.transport !== 'screencast') {
      return focusView(view)
    }
    if (!screen) return change('view', view)
    if (screen.mode === 'view') {
      setWatchedScopeId(view.scopeId)
      return
    }
    if (screen.leaseId === undefined) return change('takeover', view)
    const life = begin()
    if (!life) return
    setSwitching(view.scopeId)
    try {
      const result = await focusDesktopView(connection, { leaseId: screen.leaseId, ...targetOf(view) })
      if (!life.active) return
      setFocus(result)
      setWatchedScopeId(result.scopeId)
    } catch {
      if (life.active) {
        setError('切换未完成，请重新选择窗口或交还控制')
        viewSync.current?.invalidate()
      }
    } finally {
      finish(life)
    }
  }

  async function requestTakeover() {
    if (capabilitiesRef.current.transport !== 'screencast' || screen?.mode !== 'view') return
    const matched = snapshot?.views.find(view => view.scopeId === watchedScopeId)
    const target = matched
      ? targetOf(matched)
      : (watchedScopeId !== 'main' ? { scopeId: watchedScopeId } : undefined)
    return change('takeover', target)
  }

  async function switchBrowserMode(mode: 'headless' | 'headed') {
    const life = begin()
    if (!life) return
    setModeSwitching(true)
    const wasOpened = opened
    const currentScopeId = watchedScopeId
    try {
      if (life.leaseId !== undefined) {
        try {
          await releaseDesktop(connection, life.leaseId)
        } catch (failure) {
          if (!(failure instanceof GatewayError && failure.status === 409)) throw failure
        }
        life.leaseId = undefined
        if (!life.active) return
        setScreen(undefined)
        setFocus(undefined)
      }
      const switched = await switchBrowserModeApi(connection, mode)
      if (!life.active) return
      const nextCaps: DesktopCapabilities = {
        ...capabilitiesRef.current,
        browserMode: switched.mode,
      }
      capabilitiesRef.current = nextCaps
      setCapabilities(nextCaps)
      const views = await fetchDesktopViews(connection)
      if (!life.active) return
      setSnapshot(views)
      setViewsError('')
      if (wasOpened) {
        const matched = views.views.find(view => view.scopeId === currentScopeId && view.windowAlive)
          ?? views.views.find(view => view.kind === 'main' && view.windowAlive)
        const next = await openDesktopV2(
          connection,
          'view',
          matched && targetOf(matched),
          nextCaps.transport,
        )
        if (!life.active) return
        life.leaseId = next.leaseId
        setScreen(next)
        setWatchedScopeId(next.scopeId)
      }
    } catch (failure) {
      if (life.active) {
        setError(failure instanceof GatewayError && failure.status === 409
          ? '当前有其他设备正在接管，请先交还控制后再切换窗口模式'
          : '切换浏览器窗口模式失败，请重试')
        viewSync.current?.invalidate()
      }
    } finally {
      if (life.active) setModeSwitching(false)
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
    const label = capabilitiesRef.current.transport === 'screencast' ? '内置浏览器' : '云电脑'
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
      const next = await openDesktopV2(connection, 'view', undefined, capabilitiesRef.current.transport)
      if (!life.active) return
      setScreen(next)
      setWatchedScopeId(next.scopeId)
    } catch (failure) {
      if (life.active) {
        if (failure instanceof GatewayError && failure.status === 503 && failure.code === 'desktop_unfence_failed') {
          setError(label + '交还控制失败，请重试')
        } else {
          life.leaseId = undefined
          setScreen(undefined)
          setFocus(undefined)
          setError(failure instanceof GatewayError && failure.status === 503
            ? '控制权已交还，但自动恢复暂不可用，请稍后点击「继续执行」'
            : failure instanceof GatewayError && failure.status === 409
              ? '无法自动恢复任务，请检查窗口状态后重试'
              : '交还控制并继续失败，请重试')
          const next = await openDesktopV2(connection, 'view', undefined, capabilitiesRef.current.transport).catch(() => undefined)
          if (life.active && next) {
            setScreen(next)
            setWatchedScopeId(next.scopeId)
          }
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
  const browserMode = capabilities.browserMode ?? (capabilities.transport === 'screencast' ? 'headless' : 'external')

  return {
    opened,
    screen,
    busy,
    error: error || viewsError,
    change,
    focusView,
    selectView,
    requestTakeover,
    switchBrowserMode,
    cutoverRef,
    views: snapshot?.views ?? [],
    waits,
    focusedScopeId,
    watchedScopeId,
    switchingScopeId,
    modeSwitching,
    cdpConnected: snapshot?.cdpConnected,
    leaseId: screen?.leaseId,
    transport: capabilities.transport,
    nativeWindowSupported: capabilities.nativeWindowSupported,
    browserMode,
    toggle: () => change(opened ? undefined : 'view'),
    release: () => change('view'),
    releaseAndResume,
    resumeWait,
    cancelWait,
    close: () => change(),
  }
}
