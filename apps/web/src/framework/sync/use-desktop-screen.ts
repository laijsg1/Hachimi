import { useEffect, useRef, useState } from 'react'
import type {
  DesktopCapabilities, DesktopMode, DesktopTakeoverWait, DesktopTicketRequest, DesktopView, DesktopViewsResponse,
} from '@hachimi/protocol'
import type { VncCutoverHandle } from '../components/VncCanvas.tsx'
import { useI18n } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import type { Connection } from '../storage.ts'
import {
  cancelDesktopWait, fetchDesktopCapabilities, fetchDesktopViews, fetchDesktopWaits, focusDesktopView,
  openDesktopV2, releaseDesktop, resumeDesktop, viewFocusDesktopView,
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

function findNewestWorker(views: readonly DesktopView[]): DesktopView | undefined {
  let best: DesktopView | undefined
  for (const view of views) {
    if (view.kind === 'worker' && view.windowAlive && (!best || view.lastActiveAtMs >= best.lastActiveAtMs)) {
      best = view
    }
  }
  return best
}

type DesktopError = { key: MessageKey; transport?: DesktopCapabilities['transport'] }

export function useDesktopScreen(connection: Connection, enabled: boolean, desktopUpdates: number) {
  const { t } = useI18n()
  const [opened, setOpened] = useState(false)
  const [screen, setScreen] = useState<Screen>()
  const [snapshot, setSnapshot] = useState<DesktopViewsResponse>()
  const [capabilities, setCapabilities] = useState<DesktopCapabilities>(defaultCapabilities)
  const [waits, setWaits] = useState<DesktopTakeoverWait[]>([])
  const [focus, setFocus] = useState<{ scopeId: string; revision: number }>()
  const [watchedScopeId, setWatchedScopeId] = useState('main')
  const [switchingScopeId, setSwitching] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<DesktopError | null>(null)
  const [viewsError, setViewsError] = useState<DesktopError | null>(null)
  const viewSync = useRef<InvalidateSync>(null)
  const capSync = useRef<InvalidateSync>(null)
  const capabilitiesRef = useRef<DesktopCapabilities>(defaultCapabilities)
  const waitSync = useRef<InvalidateSync>(null)
  const lifetime = useRef<Lifetime>(null)
  const cutoverRef = useRef<VncCutoverHandle>(null)
  const sequence = useRef(0)
  const pinnedScopeIdRef = useRef<string | null>(null)
  const seenWorkerScopesRef = useRef<Set<string>>(new Set())
  const seenWaitIdsRef = useRef<Set<string>>(new Set())
  const initializedWorkerSnapRef = useRef(false)
  const { serverUrl, bearerToken } = connection

  useEffect(() => {
    const life: Lifetime = { active: enabled, busy: false }
    lifetime.current = life
    capabilitiesRef.current = defaultCapabilities
    pinnedScopeIdRef.current = null
    seenWorkerScopesRef.current.clear()
    seenWaitIdsRef.current.clear()
    initializedWorkerSnapRef.current = false
    setOpened(false)
    setScreen(undefined)
    setSnapshot(undefined)
    setCapabilities(defaultCapabilities)
    setWaits([])
    setFocus(undefined)
    setWatchedScopeId('main')
    setSwitching(undefined)
    setBusy(false)
    setError(null)
    setViewsError(null)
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
      setViewsError(null)
    }, request.signal, () => setViewsError({ key: 'desktop.error.fetchViews', transport: capabilitiesRef.current.transport }))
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

  useEffect(() => {
    if (!opened || !snapshot) return
    const aliveWorkers = snapshot.views.filter((view) => view.kind === 'worker' && view.windowAlive)
    const aliveWorkerIds = new Set(aliveWorkers.map((view) => view.scopeId))
    if (!initializedWorkerSnapRef.current) {
      for (const worker of aliveWorkers) seenWorkerScopesRef.current.add(worker.scopeId)
      initializedWorkerSnapRef.current = true
    }
    const newlyAppearedWorkers = aliveWorkers.filter((view) => !seenWorkerScopesRef.current.has(view.scopeId))
    seenWorkerScopesRef.current = new Set(aliveWorkerIds)

    if (capabilities.transport !== 'screencast' || screen?.mode !== 'view') {
      seenWaitIdsRef.current = new Set(waits.map((wait) => wait.id))
      return
    }

    if (pinnedScopeIdRef.current !== null && pinnedScopeIdRef.current !== 'main' && !aliveWorkerIds.has(pinnedScopeIdRef.current)) {
      pinnedScopeIdRef.current = null
    }

    const newWaitView = waits
      .filter((wait) => !seenWaitIdsRef.current.has(wait.id))
      .map((wait) => aliveWorkers.find((view) => view.scopeId === wait.scopeId))
      .find((view): view is DesktopView => Boolean(view))
    seenWaitIdsRef.current = new Set(waits.map((wait) => wait.id))

    if (watchedScopeId !== 'main' && !aliveWorkerIds.has(watchedScopeId)) {
      if (pinnedScopeIdRef.current === watchedScopeId) pinnedScopeIdRef.current = null
      const fallback = newWaitView ?? findNewestWorker(aliveWorkers)
      setWatchedScopeId(fallback?.scopeId ?? 'main')
      return
    }

    if (newWaitView) {
      const pinnedOtherWorker = pinnedScopeIdRef.current !== null
        && pinnedScopeIdRef.current !== 'main'
        && pinnedScopeIdRef.current !== newWaitView.scopeId
        && aliveWorkerIds.has(pinnedScopeIdRef.current)
      if (!pinnedOtherWorker) {
        if (pinnedScopeIdRef.current === 'main') pinnedScopeIdRef.current = null
        if (watchedScopeId !== newWaitView.scopeId) setWatchedScopeId(newWaitView.scopeId)
      }
      return
    }

    if (newlyAppearedWorkers.length > 0 && pinnedScopeIdRef.current === null) {
      const newest = findNewestWorker(newlyAppearedWorkers)
      if (newest && watchedScopeId !== newest.scopeId) {
        setWatchedScopeId(newest.scopeId)
      }
    }
  }, [opened, capabilities.transport, screen?.mode, snapshot, waits, watchedScopeId])

  const focusedScopeId = focus && (!snapshot || focus.revision > snapshot.revision)
    ? focus.scopeId : snapshot?.focusedScopeId ?? 'main'

  function begin() {
    const life = lifetime.current
    if (!life?.active || life.busy) return
    life.busy = true
    setBusy(true)
    setError(null)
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
    const currentScope = capabilitiesRef.current.transport === 'screencast' ? watchedScopeId : focusedScopeId
    const resolvedTarget = toTarget(target)
    const preservedView = mode === 'view' && !resolvedTarget && currentScope !== 'main'
      ? snapshot?.views.find((view) => view.scopeId === currentScope && view.windowAlive)
      : undefined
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
        pinnedScopeIdRef.current = null
        seenWorkerScopesRef.current.clear()
        seenWaitIdsRef.current.clear()
        initializedWorkerSnapRef.current = false
        setScreen(undefined)
        setSnapshot(undefined)
        setWatchedScopeId('main')
        setViewsError(null)
        return
      }
      pinnedScopeIdRef.current = null
      let finalTarget = resolvedTarget ?? (preservedView ? targetOf(preservedView) : undefined)
      if (mode === 'takeover' && !finalTarget) {
        const candidateViews = snapshot?.views
          ?? (await fetchDesktopViews(connection).then((res) => {
            if (life.active) setSnapshot(res)
            return res.views
          }, () => undefined))
        const aliveViews = candidateViews?.filter((view) => view.windowAlive) ?? []
        const matchingWaitView = waits.some((wait) => wait.scopeId === currentScope)
          ? aliveViews.find((view) => view.scopeId === currentScope)
          : undefined
        const currentWorkerView = currentScope !== 'main'
          ? aliveViews.find((view) => view.scopeId === currentScope)
          : undefined
        const firstWaitView = waits
          .map((wait) => aliveViews.find((view) => view.scopeId === wait.scopeId))
          .find((view): view is DesktopView => Boolean(view))
        const chosen = matchingWaitView ?? currentWorkerView ?? firstWaitView
        if (chosen) {
          finalTarget = targetOf(chosen)
          setSwitching(chosen.scopeId)
        }
      }
      const next = await openDesktopV2(connection, mode, finalTarget, capabilitiesRef.current.transport)
      if (!life.active) {
        if (next.leaseId !== undefined) await releaseDesktop(connection, next.leaseId)
        return
      }
      life.leaseId = next.leaseId
      setScreen(next)
      const nextScopeId = mode === 'view' && preservedView && next.scopeId === 'main'
        ? preservedView.scopeId
        : next.scopeId
      setWatchedScopeId(nextScopeId)
      if (mode === 'takeover') setFocus(next)
      return true
    } catch (failure) {
      if (life.active) {
        const transport = capabilitiesRef.current.transport
        setError(failure instanceof GatewayError && failure.status === 409
          ? resolvedTarget ? { key: 'desktop.error.takeoverConflictWindow' } : { key: 'desktop.error.takeoverConflictTarget', transport }
          : { key: 'desktop.error.requestFailed', transport })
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
        setError({ key: 'desktop.error.notConnected' })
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
      setError({ key: 'desktop.error.switchFallbackView' })
    }
  }

  async function selectView(view: DesktopView) {
    if (capabilitiesRef.current.transport !== 'screencast') {
      if (screen?.mode === 'takeover' && screen.leaseId !== undefined) {
        return focusView(view)
      }
      const life = begin()
      if (!life) return
      setSwitching(view.scopeId)
      try {
        const result = await viewFocusDesktopView(connection, targetOf(view))
        if (!life.active) return
        setFocus(result)
        setWatchedScopeId(result.scopeId)
      } catch (failure) {
        if (life.active) {
          const transport = capabilitiesRef.current.transport
          setError(failure instanceof GatewayError && failure.status === 409
            ? { key: 'desktop.error.takeoverConflictTarget', transport }
            : { key: 'desktop.error.requestFailed', transport })
          viewSync.current?.invalidate()
        }
      } finally {
        finish(life)
      }
      return
    }
    if (!screen) return change('view', view)
    if (screen.mode === 'view') {
      pinnedScopeIdRef.current = view.scopeId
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
        setError({ key: 'desktop.error.switchPaused' })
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
          ? { key: 'desktop.error.resumeConflict' }
          : { key: 'desktop.error.resumeFailed' })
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
        setError({ key: 'desktop.error.dismissFailed' })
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
    const transport = capabilitiesRef.current.transport
    const currentScope = transport === 'screencast' ? watchedScopeId : focusedScopeId
    const preservedView = currentScope !== 'main'
      ? snapshot?.views.find((view) => view.scopeId === currentScope && view.windowAlive)
      : undefined
    const preservedTarget = preservedView ? targetOf(preservedView) : undefined
    try {
      await releaseDesktop(connection, life.leaseId, waitId)
      life.leaseId = undefined
      if (!life.active) return
      setWaits((current) => current.filter((item) => item.id !== waitId))
      setScreen(undefined)
      setOpened(true)
      setFocus(undefined)
      pinnedScopeIdRef.current = null
      waitSync.current?.invalidate()
      viewSync.current?.invalidate()
      const next = await openDesktopV2(connection, 'view', preservedTarget, capabilitiesRef.current.transport)
      if (!life.active) return
      setScreen(next)
      setWatchedScopeId(next.scopeId !== 'main' ? next.scopeId : (preservedView?.scopeId ?? next.scopeId))
    } catch (failure) {
      if (life.active) {
        if (failure instanceof GatewayError && failure.status === 503 && failure.code === 'desktop_unfence_failed') {
          setError({ key: 'desktop.error.releaseFailed', transport })
        } else {
          life.leaseId = undefined
          setScreen(undefined)
          setFocus(undefined)
          pinnedScopeIdRef.current = null
          setError(failure instanceof GatewayError && failure.status === 503
            ? { key: 'desktop.error.releaseAutoResumeUnavailable' }
            : failure instanceof GatewayError && failure.status === 409
              ? { key: 'desktop.error.releaseResumeConflict' }
              : { key: 'desktop.error.releaseResumeFailed' })
          const next = await openDesktopV2(connection, 'view', preservedTarget, capabilitiesRef.current.transport).catch(() => undefined)
          if (life.active && next) {
            setScreen(next)
            setWatchedScopeId(next.scopeId !== 'main' ? next.scopeId : (preservedView?.scopeId ?? next.scopeId))
          }
        }
        waitSync.current?.invalidate()
        viewSync.current?.invalidate()
      }
    } finally {
      finish(life)
    }
  }

  const formatDesktopError = (item: DesktopError | null): string => {
    if (!item) return ''
    if (!item.transport) return t(item.key)
    const target = t(item.transport === 'screencast' ? 'desktop.builtinBrowser' : 'desktop.cloudDesktop')
    return t(item.key, { target })
  }

  return {
    opened,
    screen,
    busy,
    error: formatDesktopError(error) || formatDesktopError(viewsError),
    change,
    focusView,
    selectView,
    requestTakeover,
    cutoverRef,
    views: snapshot?.views ?? [],
    waits,
    focusedScopeId,
    watchedScopeId,
    switchingScopeId,
    cdpConnected: snapshot?.cdpConnected,
    leaseId: screen?.leaseId,
    transport: capabilities.transport,
    toggle: () => change(opened ? undefined : 'view'),
    release: () => change('view'),
    releaseAndResume,
    resumeWait,
    cancelWait,
    close: () => change(),
  }
}
