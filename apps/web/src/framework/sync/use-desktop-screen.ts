import { useEffect, useRef, useState } from 'react'
import type {
  DesktopCapabilities, DesktopMode, DesktopTakeoverWait, DesktopTicketRequest, DesktopView, DesktopViewsResponse,
} from '@hachimi/protocol'
import type { VncCutoverHandle } from '../components/VncCanvas.tsx'
import { useI18n } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { gatewayOrigin } from '../storage.ts'
import type { Connection } from '../storage.ts'
import {
  cancelDesktopWait, fetchDesktopCapabilities, fetchDesktopViews, fetchDesktopWaits, focusDesktopView,
  openDesktopV2, releaseDesktop, resumeDesktop, viewFocusDesktopView,
} from './desktop-connection.ts'
import { InvalidateSync } from './invalidate-sync.ts'
import { GatewayError } from './gateway-api.ts'

type Screen = Awaited<ReturnType<typeof openDesktopV2>>
type DesktopTarget = Pick<DesktopTicketRequest, 'scopeId' | 'expectedOwnerId' | 'expectedIncarnation'>
type Lifetime = {
  active: boolean
  activeOpId: number | null
  closeEpoch: number
  leaseId?: number
  inFlightRelease: { leaseId: number; promise: Promise<void> } | null
  inFlightTakeoverCleanup: Promise<void> | null
}

const pendingCleanupByConnection = new Map<string, Promise<void>>()

function connectionKey(connection: Connection): string {
  return `${gatewayOrigin(connection.serverUrl)}\0${connection.bearerToken}`
}

function enqueueCleanup(connKey: string, task: Promise<void>): void {
  const prev = pendingCleanupByConnection.get(connKey) ?? Promise.resolve()
  const tail = prev.then(() => task.catch(() => undefined), () => task.catch(() => undefined))
  pendingCleanupByConnection.set(connKey, tail)
  void tail.finally(() => {
    if (pendingCleanupByConnection.get(connKey) === tail) {
      pendingCleanupByConnection.delete(connKey)
    }
  })
}

async function awaitPendingCleanup(connKey: string): Promise<void> {
  while (true) {
    const pending = pendingCleanupByConnection.get(connKey)
    if (!pending) return
    await pending
  }
}

function scheduleLifetimeCleanup(life: Lifetime, connKey: string, connection: Connection) {
  if (life.inFlightTakeoverCleanup) {
    enqueueCleanup(connKey, life.inFlightTakeoverCleanup)
    life.inFlightTakeoverCleanup = null
  }
  if (life.inFlightRelease) {
    enqueueCleanup(connKey, life.inFlightRelease.promise)
    return
  }
  if (life.leaseId !== undefined) {
    const heldLease = life.leaseId
    life.leaseId = undefined
    const releasePromise = releaseDesktop(connection, heldLease).then(() => undefined, () => undefined)
    const entry = { leaseId: heldLease, promise: releasePromise }
    life.inFlightRelease = entry
    void releasePromise.finally(() => {
      if (life.inFlightRelease === entry) life.inFlightRelease = null
    })
    enqueueCleanup(connKey, releasePromise)
  }
}

async function reconcileHeldLease(connection: Connection, heldLease: number): Promise<{
  status: 'cleared' | 'held' | 'unreachable'
  views?: DesktopViewsResponse
}> {
  try {
    const views = await fetchDesktopViews(connection)
    const leaseStillActive = views.leaseId === heldLease && views.state !== 'none'
    return { status: leaseStillActive ? 'held' : 'cleared', views }
  } catch {
    return { status: 'unreachable' }
  }
}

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
  const [controlBusy, setControlBusy] = useState(false)
  const [error, setError] = useState<DesktopError | null>(null)
  const [viewsError, setViewsError] = useState<DesktopError | null>(null)
  const viewSync = useRef<InvalidateSync>(null)
  const capSync = useRef<InvalidateSync>(null)
  const capabilitiesRef = useRef<DesktopCapabilities>(defaultCapabilities)
  const waitSync = useRef<InvalidateSync>(null)
  const lifetime = useRef<Lifetime>(null)
  const opSeqRef = useRef(0)
  const cutoverRef = useRef<VncCutoverHandle>(null)
  const sequence = useRef(0)
  const pinnedScopeIdRef = useRef<string | null>(null)
  const seenWorkerScopesRef = useRef<Set<string>>(new Set())
  const seenWaitIdsRef = useRef<Set<string>>(new Set())
  const initializedWorkerSnapRef = useRef(false)
  const { serverUrl, bearerToken } = connection

  useEffect(() => {
    const life: Lifetime = {
      active: enabled,
      activeOpId: null,
      closeEpoch: 0,
      inFlightRelease: null,
      inFlightTakeoverCleanup: null,
    }
    const conn = { serverUrl, bearerToken }
    const connKey = connectionKey(conn)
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
    setControlBusy(false)
    setError(null)
    setViewsError(null)
    return () => {
      life.active = false
      life.activeOpId = null
      scheduleLifetimeCleanup(life, connKey, conn)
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

  function begin(isControlTransition = true) {
    const life = lifetime.current
    if (!life?.active || life.activeOpId !== null) return
    const opId = ++opSeqRef.current
    const closeEpoch = life.closeEpoch
    life.activeOpId = opId
    setBusy(true)
    if (isControlTransition) setControlBusy(true)
    setError(null)
    const isStale = () => !life.active || life.closeEpoch !== closeEpoch || life.activeOpId !== opId
    return { life, opId, closeEpoch, isStale }
  }

  function finish(life: Lifetime, opId: number) {
    if (!life.active || life.activeOpId !== opId) return
    life.activeOpId = null
    setSwitching(undefined)
    setBusy(false)
    setControlBusy(false)
  }

  function close() {
    const life = lifetime.current
    if (!life?.active) return
    life.closeEpoch += 1
    life.activeOpId = null
    cutoverRef.current?.disconnect()
    scheduleLifetimeCleanup(life, connectionKey(connection), connection)
    pinnedScopeIdRef.current = null
    seenWorkerScopesRef.current.clear()
    seenWaitIdsRef.current.clear()
    initializedWorkerSnapRef.current = false
    setOpened(false)
    setBusy(false)
    setControlBusy(false)
    setSwitching(undefined)
    setScreen(undefined)
    setSnapshot(undefined)
    setFocus(undefined)
    setWatchedScopeId('main')
    setViewsError(null)
    setError(null)
  }

  async function change(mode?: DesktopMode, target?: DesktopView | DesktopTarget) {
    if (!mode) {
      close()
      return
    }
    const op = begin(true)
    if (!op) return
    const { life, opId, isStale } = op
    const connKey = connectionKey(connection)
    const currentScope = capabilitiesRef.current.transport === 'screencast' ? watchedScopeId : focusedScopeId
    const resolvedTarget = toTarget(target)
    const preservedView = mode === 'view' && !resolvedTarget && currentScope !== 'main'
      ? snapshot?.views.find((view) => view.scopeId === currentScope && view.windowAlive)
      : undefined
    if (resolvedTarget?.scopeId) setSwitching(resolvedTarget.scopeId)
    try {
      if (life.leaseId !== undefined) {
        const heldLease = life.leaseId
        cutoverRef.current?.disconnectIfConnecting()
        const releaseDeferred = Promise.withResolvers<void>()
        const releaseEntry = { leaseId: heldLease, promise: releaseDeferred.promise }
        life.inFlightRelease = releaseEntry
        let releaseClearedAfterError = false
        let releaseError: unknown
        try {
          try {
            await releaseDesktop(connection, heldLease)
            if (life.leaseId === heldLease) life.leaseId = undefined
          } catch (failure) {
            // A conflicting owner means this canvas has already lost its lease.
            if (failure instanceof GatewayError && failure.status === 409) {
              if (life.leaseId === heldLease) life.leaseId = undefined
            } else if (isStale()) {
              await releaseDesktop(connection, heldLease).catch(() => undefined)
              if (life.leaseId === heldLease) life.leaseId = undefined
              return
            } else {
              const reconciled = await reconcileHeldLease(connection, heldLease)
              if (isStale()) {
                if (reconciled.status !== 'cleared' && life.leaseId === heldLease) {
                  await releaseDesktop(connection, heldLease).catch(() => undefined)
                  if (life.leaseId === heldLease) life.leaseId = undefined
                } else if (reconciled.status === 'cleared' && life.leaseId === heldLease) {
                  life.leaseId = undefined
                }
                return
              }
              if (reconciled.views) setSnapshot(reconciled.views)
              if (reconciled.status === 'cleared') {
                if (life.leaseId === heldLease) life.leaseId = undefined
                releaseClearedAfterError = true
                releaseError = failure
              } else {
                throw failure
              }
            }
          }
        } finally {
          if (life.inFlightRelease === releaseEntry) life.inFlightRelease = null
          releaseDeferred.resolve()
        }
        if (isStale()) return
        setScreen(undefined)
        if (releaseClearedAfterError) {
          setOpened(true)
          setFocus(undefined)
          pinnedScopeIdRef.current = null
          const transport = capabilitiesRef.current.transport
          const isUnfenceFailed = releaseError instanceof GatewayError && releaseError.status === 503 && releaseError.code === 'desktop_unfence_failed'
          setError({ key: isUnfenceFailed ? 'desktop.error.releaseFailed' : 'desktop.error.requestFailed', transport })
          const fallbackTarget = preservedView ? targetOf(preservedView) : undefined
          const next = await openDesktopV2(connection, 'view', fallbackTarget, transport).catch(() => undefined)
          if (!isStale() && next) {
            setScreen(next)
            const nextScopeId = preservedView && next.scopeId === 'main' ? preservedView.scopeId : next.scopeId
            setWatchedScopeId(nextScopeId)
          }
          viewSync.current?.invalidate()
          return false
        }
      }
      if (isStale()) return
      setOpened(true)
      setFocus(undefined)
      pinnedScopeIdRef.current = null
      if (mode === 'takeover') {
        await awaitPendingCleanup(connKey)
        if (isStale()) return
      }
      let finalTarget = resolvedTarget ?? (preservedView ? targetOf(preservedView) : undefined)
      if (mode === 'takeover' && !finalTarget) {
        const candidateViews = snapshot?.views
          ?? (await fetchDesktopViews(connection).then((res) => {
            if (!isStale()) setSnapshot(res)
            return res.views
          }, () => undefined))
        if (isStale()) return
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
      let next: Screen
      if (mode === 'takeover') {
        const cleanupDeferred = Promise.withResolvers<void>()
        const cleanupPromise = cleanupDeferred.promise
        life.inFlightTakeoverCleanup = cleanupPromise
        try {
          next = await openDesktopV2(connection, mode, finalTarget, capabilitiesRef.current.transport)
          if (isStale()) {
            if (next.leaseId !== undefined) {
              await releaseDesktop(connection, next.leaseId).catch(() => undefined)
            }
            return
          }
        } finally {
          if (life.inFlightTakeoverCleanup === cleanupPromise) life.inFlightTakeoverCleanup = null
          cleanupDeferred.resolve()
        }
      } else {
        next = await openDesktopV2(connection, mode, finalTarget, capabilitiesRef.current.transport)
        if (isStale()) {
          if (next.leaseId !== undefined) {
            await releaseDesktop(connection, next.leaseId).catch(() => undefined)
          }
          return
        }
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
      if (!isStale()) {
        const transport = capabilitiesRef.current.transport
        const isUnfenceFailed = failure instanceof GatewayError && failure.status === 503 && failure.code === 'desktop_unfence_failed'
        setError(isUnfenceFailed
          ? { key: 'desktop.error.releaseFailed', transport }
          : failure instanceof GatewayError && failure.status === 409
            ? resolvedTarget ? { key: 'desktop.error.takeoverConflictWindow' } : { key: 'desktop.error.takeoverConflictTarget', transport }
            : { key: 'desktop.error.requestFailed', transport })
        viewSync.current?.invalidate()
      }
    } finally {
      finish(life, opId)
    }
  }

  async function focusView(view: DesktopView) {
    if (screen?.mode !== 'takeover' || screen.leaseId === undefined) return change('takeover', view)
    const op = begin(true)
    if (!op) return
    const { life, opId, closeEpoch, isStale } = op
    const canvas = cutoverRef.current
    const cutoverSeq = ++sequence.current
    let shouldFallback = false
    setSwitching(view.scopeId)
    try {
      if (!canvas?.pauseAndSendCutover(cutoverSeq)) {
        setError({ key: 'desktop.error.notConnected' })
        return
      }
      const result = await focusDesktopView(connection, { leaseId: screen.leaseId, ...targetOf(view), cutoverSeq })
      if (isStale() || canvas !== cutoverRef.current) return
      setFocus(result)
      canvas.resumeInput()
      return
    } catch {
      if (!isStale()) {
        shouldFallback = true
        viewSync.current?.invalidate()
      }
    } finally {
      finish(life, opId)
    }
    // The gateway may already have released the lease after the WS marker.
    if (shouldFallback && life.active && life.closeEpoch === closeEpoch && life.leaseId === screen.leaseId
      && await change('view') && life.active && life.closeEpoch === closeEpoch) {
      setError({ key: 'desktop.error.switchFallbackView' })
    }
  }

  async function selectView(view: DesktopView) {
    if (capabilitiesRef.current.transport !== 'screencast') {
      if (screen?.mode === 'takeover' && screen.leaseId !== undefined) {
        return focusView(view)
      }
      const op = begin(true)
      if (!op) return
      const { life, opId, isStale } = op
      setSwitching(view.scopeId)
      try {
        const result = await viewFocusDesktopView(connection, targetOf(view))
        if (isStale()) return
        setFocus(result)
        setWatchedScopeId(result.scopeId)
      } catch (failure) {
        if (!isStale()) {
          const transport = capabilitiesRef.current.transport
          setError(failure instanceof GatewayError && failure.status === 409
            ? { key: 'desktop.error.takeoverConflictTarget', transport }
            : { key: 'desktop.error.requestFailed', transport })
          viewSync.current?.invalidate()
        }
      } finally {
        finish(life, opId)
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
    const op = begin(true)
    if (!op) return
    const { life, opId, isStale } = op
    setSwitching(view.scopeId)
    try {
      const result = await focusDesktopView(connection, { leaseId: screen.leaseId, ...targetOf(view) })
      if (isStale()) return
      setFocus(result)
      setWatchedScopeId(result.scopeId)
    } catch {
      if (!isStale()) {
        setError({ key: 'desktop.error.switchPaused' })
        viewSync.current?.invalidate()
      }
    } finally {
      finish(life, opId)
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
    const op = begin(false)
    if (!op) return
    const { life, opId, isStale } = op
    try {
      await resumeDesktop(connection, { waitId: wait.id, scopeId: wait.scopeId })
      if (isStale()) return
      setWaits((current) => current.filter((item) => item.id !== wait.id))
      waitSync.current?.invalidate()
      viewSync.current?.invalidate()
    } catch (failure) {
      if (!isStale()) {
        setError(failure instanceof GatewayError && failure.status === 409
          ? { key: 'desktop.error.resumeConflict' }
          : { key: 'desktop.error.resumeFailed' })
        waitSync.current?.invalidate()
        viewSync.current?.invalidate()
      }
    } finally {
      finish(life, opId)
    }
  }

  async function cancelWait(wait: DesktopTakeoverWait) {
    const op = begin(false)
    if (!op) return
    const { life, opId, isStale } = op
    try {
      await cancelDesktopWait(connection, wait.id)
      if (isStale()) return
      setWaits((current) => current.filter((item) => item.id !== wait.id))
      waitSync.current?.invalidate()
    } catch {
      if (!isStale()) {
        setError({ key: 'desktop.error.dismissFailed' })
        waitSync.current?.invalidate()
      }
    } finally {
      finish(life, opId)
    }
  }

  async function releaseAndResume(waitId: string) {
    const op = begin(true)
    if (!op) return
    const { life, opId, isStale } = op
    if (life.leaseId === undefined) {
      finish(life, opId)
      return change('view')
    }
    const heldLease = life.leaseId
    const transport = capabilitiesRef.current.transport
    const currentScope = transport === 'screencast' ? watchedScopeId : focusedScopeId
    const preservedView = currentScope !== 'main'
      ? snapshot?.views.find((view) => view.scopeId === currentScope && view.windowAlive)
      : undefined
    const preservedTarget = preservedView ? targetOf(preservedView) : undefined
    const releaseDeferred = Promise.withResolvers<void>()
    const releaseEntry = { leaseId: heldLease, promise: releaseDeferred.promise }
    life.inFlightRelease = releaseEntry
    let releaseSettled = false
    const settleRelease = () => {
      if (releaseSettled) return
      releaseSettled = true
      if (life.inFlightRelease === releaseEntry) life.inFlightRelease = null
      releaseDeferred.resolve()
    }
    try {
      cutoverRef.current?.disconnectIfConnecting()
      await releaseDesktop(connection, heldLease, waitId)
      if (life.leaseId === heldLease) life.leaseId = undefined
      settleRelease()
      if (isStale()) return
      setWaits((current) => current.filter((item) => item.id !== waitId))
      setScreen(undefined)
      setOpened(true)
      setFocus(undefined)
      pinnedScopeIdRef.current = null
      waitSync.current?.invalidate()
      viewSync.current?.invalidate()
      const next = await openDesktopV2(connection, 'view', preservedTarget, capabilitiesRef.current.transport)
      if (isStale()) return
      setScreen(next)
      setWatchedScopeId(next.scopeId !== 'main' ? next.scopeId : (preservedView?.scopeId ?? next.scopeId))
    } catch (failure) {
      const isUnfenceFailed = failure instanceof GatewayError && failure.status === 503 && failure.code === 'desktop_unfence_failed'
      const isAmbiguous = isUnfenceFailed
        || (failure instanceof GatewayError && failure.status === 404 && failure.code === 'takeover_wait_missing')
        || (failure instanceof GatewayError && failure.status === 409 && failure.code === 'takeover_scope_mismatch')
        || !(failure instanceof GatewayError)

      let leaseCleared = !isAmbiguous
      let reconciledViews: DesktopViewsResponse | undefined
      if (isAmbiguous) {
        const reconciled = await reconcileHeldLease(connection, heldLease)
        reconciledViews = reconciled.views
        leaseCleared = reconciled.status === 'cleared'
      }

      if (isStale()) {
        if (!leaseCleared && life.leaseId === heldLease) {
          await releaseDesktop(connection, heldLease).catch(() => undefined)
          if (life.leaseId === heldLease) life.leaseId = undefined
        } else if (leaseCleared && life.leaseId === heldLease) {
          life.leaseId = undefined
        }
        settleRelease()
        return
      }

      if (reconciledViews) setSnapshot(reconciledViews)

      if (!leaseCleared) {
        settleRelease()
        if (isUnfenceFailed) {
          setError({ key: 'desktop.error.releaseFailed', transport })
        } else {
          setError(failure instanceof GatewayError && failure.status === 409
            ? { key: 'desktop.error.releaseResumeConflict' }
            : { key: 'desktop.error.releaseResumeFailed' })
        }
      } else {
        if (life.leaseId === heldLease) life.leaseId = undefined
        settleRelease()
        setScreen(undefined)
        setFocus(undefined)
        pinnedScopeIdRef.current = null
        setError(isUnfenceFailed
          ? { key: 'desktop.error.releaseFailed', transport }
          : failure instanceof GatewayError && failure.status === 503
            ? { key: 'desktop.error.releaseAutoResumeUnavailable' }
            : failure instanceof GatewayError && failure.status === 409
              ? { key: 'desktop.error.releaseResumeConflict' }
              : { key: 'desktop.error.releaseResumeFailed' })
        const next = await openDesktopV2(connection, 'view', preservedTarget, capabilitiesRef.current.transport).catch(() => undefined)
        if (!isStale() && next) {
          setScreen(next)
          setWatchedScopeId(next.scopeId !== 'main' ? next.scopeId : (preservedView?.scopeId ?? next.scopeId))
        }
      }
      waitSync.current?.invalidate()
      viewSync.current?.invalidate()
    } finally {
      settleRelease()
      finish(life, opId)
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
    controlBusy,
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
    toggle: () => (opened ? close() : change('view')),
    release: () => change('view'),
    releaseAndResume,
    resumeWait,
    cancelWait,
    close,
  }
}
