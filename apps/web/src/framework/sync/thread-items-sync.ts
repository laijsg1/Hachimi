import type { TaskThreadItem, TaskThreadItemsResponse } from '@hachimi/protocol'
import { t } from '../i18n/index.ts'
import { GatewayError, itemsPageSize } from './gateway-api.ts'
import type { GatewayApi } from './gateway-api.ts'
import { throwIfAborted } from './gateway-transport.ts'
import { InvalidateSync } from './invalidate-sync.ts'
import { SyncCursor } from './sync-cursor.ts'

export type ThreadItemsSyncOptions = {
  sessionId?: string
  api: GatewayApi
  signal: AbortSignal
  publish: () => void
  isConnected: () => boolean
  isWireOpen: () => boolean
  getGeneration: () => number
}

export function createThreadItemsSync({
  sessionId,
  api,
  signal,
  publish,
  isConnected,
  isWireOpen,
  getGeneration,
}: ThreadItemsSyncOptions) {
  const cursor = new SyncCursor<TaskThreadItem>()
  let totalCount = 0
  let loaded = false
  let supported = false
  let error: string | null = null
  let failedOp: 'bootstrap' | 'catchup' | 'older' | null = null
  let paging = false
  let needsCatchup = false
  let highestSeenSeq = 0

  const catchup = new InvalidateSync(async () => {
    if (!sessionId || !isWireOpen() || !supported || paging || !needsCatchup) return
    const generation = getGeneration()
    needsCatchup = false
    try {
      for (;;) {
        const page = await api.threadItems(sessionId, 'after', cursor.syncedSeq, itemsPageSize)
        if (signal.aborted || !isWireOpen() || getGeneration() !== generation) return
        if (paging) { needsCatchup = true; return }
        const result = cursor.receive('delta', page.items)
        totalCount = Math.max(totalCount, page.totalCount, cursor.syncedSeq)
        loaded = true
        if (failedOp !== 'older') {
          error = null
          failedOp = null
        }
        if (result.advanced) publish()
        if (result.gap) {
          needsCatchup = true
          error = t('tasks.items.loadFailed')
          failedOp = 'bootstrap'
          publish()
          return
        }
        if (page.items.length < itemsPageSize) {
          if (highestSeenSeq > cursor.syncedSeq) needsCatchup = true
          return
        }
      }
    } catch (caught) {
      if (signal.aborted || getGeneration() !== generation) return
      if (caught instanceof GatewayError && caught.status === 404) {
        supported = false
        needsCatchup = false
        error = null
        failedOp = null
      } else {
        needsCatchup = true
        error = t('tasks.items.loadFailed')
        failedOp = 'catchup'
      }
      publish()
    }
  }, signal, () => {})

  function applyBootstrap(data: {
    taskThreadsLevel: number
    threadItems?: TaskThreadItemsResponse
    threadItemsError?: true
  }) {
    if (!sessionId) return
    supported = data.taskThreadsLevel >= 8
    if (!supported) {
      error = null
      failedOp = null
      return
    }
    if (data.threadItemsError) {
      error = t('tasks.items.loadFailed')
      failedOp = 'bootstrap'
      return
    }
    if (!data.threadItems) return
    const incoming = data.threadItems
    try {
      if (!loaded || cursor.syncedSeq === 0) {
        cursor.bootstrap(incoming.items, incoming.syncedSeq, incoming.oldestLoadedSeq)
      } else if (incoming.syncedSeq > cursor.syncedSeq) {
        needsCatchup = true
      }
      totalCount = Math.max(totalCount, incoming.totalCount, cursor.syncedSeq)
      loaded = true
      error = null
      failedOp = null
      if (highestSeenSeq > cursor.syncedSeq || incoming.syncedSeq > cursor.syncedSeq) {
        needsCatchup = true
        catchup.invalidate()
      }
    } catch {
      error = t('tasks.items.loadFailed')
      failedOp = 'bootstrap'
    }
  }

  function receive(item: TaskThreadItem) {
    if (!sessionId || item.sessionId !== sessionId) return
    supported = true
    highestSeenSeq = Math.max(highestSeenSeq, item.seq)
    totalCount = Math.max(totalCount, item.seq)
    if (!loaded || paging) {
      needsCatchup = true
      catchup.invalidate()
      publish()
      return
    }
    const result = cursor.receive('push', [item])
    if (result.gap) {
      needsCatchup = true
      catchup.invalidate()
    }
    if (result.advanced) {
      error = null
      failedOp = null
      publish()
    }
  }

  function onWireReconnect() {
    needsCatchup ||= Boolean(sessionId && loaded && supported)
  }

  function onWireDisconnect() {
    paging = false
  }

  async function loadOlder() {
    if (!sessionId || !supported || paging || !isConnected() || cursor.oldestLoadedSeq <= 1) return
    const generation = getGeneration()
    paging = true
    if (failedOp === 'older') {
      error = null
      failedOp = null
    }
    publish()
    try {
      const page = await api.threadItems(sessionId, 'before', cursor.oldestLoadedSeq, itemsPageSize)
      throwIfAborted(signal)
      if (generation !== getGeneration()) return
      cursor.prepend(page.items)
      totalCount = Math.max(totalCount, page.totalCount, cursor.syncedSeq)
    } catch (caught) {
      if (signal.aborted || generation !== getGeneration()) return
      if (caught instanceof GatewayError && caught.status === 404) {
        supported = false
        needsCatchup = false
        error = null
        failedOp = null
      } else {
        error = t('tasks.items.loadFailed')
        failedOp = 'older'
      }
    } finally {
      if (generation === getGeneration()) {
        paging = false
        if (!signal.aborted) {
          if (highestSeenSeq > cursor.syncedSeq) needsCatchup = true
          catchup.invalidate()
          publish()
        }
      }
    }
  }

  async function retry() {
    if (!sessionId || paging || !isConnected()) return
    if (failedOp === 'older' && loaded && supported && cursor.oldestLoadedSeq > 1) {
      return loadOlder()
    }
    const generation = getGeneration()
    const retryOp = failedOp
    paging = true
    error = null
    failedOp = null
    publish()
    try {
      if (retryOp === 'catchup' && loaded && supported) {
        for (;;) {
          const page = await api.threadItems(sessionId, 'after', cursor.syncedSeq, itemsPageSize)
          throwIfAborted(signal)
          if (generation !== getGeneration()) return
          const result = cursor.receive('delta', page.items)
          totalCount = Math.max(totalCount, page.totalCount, cursor.syncedSeq)
          if (result.gap) {
            const latest = await api.threadItems(sessionId, undefined, undefined, itemsPageSize)
            throwIfAborted(signal)
            if (generation !== getGeneration()) return
            cursor.bootstrap(latest.items, latest.syncedSeq, latest.oldestLoadedSeq)
            totalCount = Math.max(latest.totalCount, cursor.syncedSeq)
            break
          }
          if (page.items.length < itemsPageSize) break
        }
        needsCatchup = highestSeenSeq > cursor.syncedSeq
        return
      }
      const page = await api.threadItems(sessionId, undefined, undefined, itemsPageSize)
      throwIfAborted(signal)
      if (generation !== getGeneration()) return
      cursor.bootstrap(page.items, page.syncedSeq, page.oldestLoadedSeq)
      totalCount = Math.max(page.totalCount, cursor.syncedSeq)
      loaded = true
      supported = true
      error = null
      failedOp = null
      needsCatchup = highestSeenSeq > cursor.syncedSeq
    } catch (caught) {
      if (signal.aborted || generation !== getGeneration()) return
      if (caught instanceof GatewayError && caught.status === 404) {
        supported = false
        needsCatchup = false
        error = null
        failedOp = null
      } else {
        if (retryOp === 'catchup' || highestSeenSeq > cursor.syncedSeq) needsCatchup = true
        error = t('tasks.items.loadFailed')
        failedOp = retryOp === 'catchup' ? 'catchup' : 'bootstrap'
      }
    } finally {
      if (generation === getGeneration()) {
        paging = false
        if (!signal.aborted) {
          if (highestSeenSeq > cursor.syncedSeq) needsCatchup = true
          catchup.invalidate()
          publish()
        }
      }
    }
  }

  return {
    applyBootstrap,
    receive,
    onWireReconnect,
    onWireDisconnect,
    loadOlder,
    retry,
    snapshot: () => ({
      items: cursor.messages,
      itemsSyncedSeq: cursor.syncedSeq,
      itemsOldestLoadedSeq: cursor.oldestLoadedSeq,
      itemsTotalCount: totalCount,
      itemsSupported: supported,
      itemsLoaded: loaded,
      itemsError: error,
      itemsPaging: paging,
    }),
  }
}
