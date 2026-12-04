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

function subscribeMedia(query: string) {
  return (listener: () => void) => {
    const media = window.matchMedia(query)
    media.addEventListener('change', listener)
    return () => media.removeEventListener('change', listener)
  }
}

const desktop = '(min-width: 960px)'
const narrow = '(min-width: 960px) and (max-width: 1200px)'
const finePointer = '(hover: hover) and (pointer: fine)'
const subscribeDesktop = subscribeMedia(desktop)
const subscribeNarrow = subscribeMedia(narrow)
const subscribeFinePointer = subscribeMedia(finePointer)

export function useAppViewport() {
  const height = useSyncExternalStore(subscribeViewport, viewportHeight)
  return {
    height,
    desktop: useSyncExternalStore(subscribeDesktop, () => window.matchMedia(desktop).matches),
    narrowDesktop: useSyncExternalStore(subscribeNarrow, () => window.matchMedia(narrow).matches),
    finePointer: useSyncExternalStore(subscribeFinePointer, () => window.matchMedia(finePointer).matches),
  }
}
