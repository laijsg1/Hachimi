import { useSyncExternalStore } from 'react'

function subscribeViewport(listener: () => void) {
  const viewport = window.visualViewport
  viewport?.addEventListener('resize', listener)
  return () => viewport?.removeEventListener('resize', listener)
}

function viewportHeight() {
  const viewport = window.visualViewport
  return viewport && viewport.scale === 1 ? Math.round(viewport.height) + 'px' : undefined
}

function desktopQuery() {
  return window.matchMedia('(min-width: 768px)')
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
