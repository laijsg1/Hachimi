import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { ScopedConnection } from '../storage.ts'
import { ambientStore } from './ambient-store.ts'
import type { AmbientSurface } from './ambient-store.ts'

export function useAmbient(
  { serverUrl, bearerToken, onUnauthorized }: ScopedConnection,
  revision: number,
  connected = true,
  options?: { clearStaleFeedbackOnMount?: AmbientSurface },
) {
  const store = useMemo(() => ambientStore(serverUrl, bearerToken, onUnauthorized), [serverUrl, bearerToken, onUnauthorized])
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const clearSurface = options?.clearStaleFeedbackOnMount
  useEffect(() => {
    if (clearSurface) store.clearFeedback(clearSurface)
  }, [store, clearSurface])
  useEffect(() => { store.observe(connected, revision) }, [store, connected, revision])
  return {
    ...state,
    busy: state.busy || !connected,
    refresh: store.refresh,
    retry: store.retry,
    dismissFeedback: store.dismissFeedback,
    run: store.run,
  }
}
