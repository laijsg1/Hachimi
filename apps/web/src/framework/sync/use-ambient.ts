import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { Connection } from '../storage.ts'
import { ambientStore } from './ambient-store.ts'

export function useAmbient({ serverUrl, bearerToken }: Connection, revision: number, connected = true) {
  const store = useMemo(() => ambientStore(serverUrl, bearerToken), [serverUrl, bearerToken])
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  useEffect(() => { store.observe(connected, revision) }, [store, connected, revision])
  return { ...state, busy: state.busy || !connected, retry: store.retry, run: store.run }
}
