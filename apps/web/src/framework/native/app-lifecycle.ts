let nativeActive: boolean | undefined
const listeners = new Set<(reconnect: boolean) => void>()

export function nativeAppState() {
  return nativeActive
}

export function setNativeAppState(active: boolean) {
  nativeActive = active
  if (!active) for (const listener of listeners) listener(false)
}

export function wakeNativeConnection() {
  for (const listener of listeners) listener(true)
}

export function subscribeNativeConnection(listener: (reconnect: boolean) => void, signal: AbortSignal) {
  listeners.add(listener)
  signal.addEventListener('abort', () => listeners.delete(listener), { once: true })
}
