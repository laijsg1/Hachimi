import { useSyncExternalStore } from 'react'

const keyboardListeners = new Set<() => void>()
let keyboardHeight = 0

export function setNativeKeyboardHeight(height: number) {
  keyboardHeight = height
  for (const listener of keyboardListeners) listener()
}

function subscribeViewport(listener: () => void) {
  const viewport = window.visualViewport
  viewport?.addEventListener('resize', listener)
  keyboardListeners.add(listener)
  return () => {
    keyboardListeners.delete(listener)
    viewport?.removeEventListener('resize', listener)
  }
}

function viewportHeight() {
  const viewport = window.visualViewport
  if (keyboardHeight > 0) {
    const available = Math.max(0, window.innerHeight - keyboardHeight)
    return Math.round(viewport?.scale === 1 ? Math.min(available, viewport.height) : available) + 'px'
  }
  return viewport && viewport.scale === 1 ? Math.round(viewport.height) + 'px' : undefined
}

function desktopQuery() {
  return window.matchMedia('(min-width: 960px)')
}

function subscribeDesktop(listener: () => void) {
  const query = desktopQuery()
  query.addEventListener('change', listener)
  return () => query.removeEventListener('change', listener)
}

export function useAppViewport() {
  const height = useSyncExternalStore(subscribeViewport, viewportHeight)
  const desktop = useSyncExternalStore(subscribeDesktop, () => desktopQuery().matches)
  return { height, desktop }
}
