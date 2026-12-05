import { useSyncExternalStore } from 'react'

export type ViewportRect = {
  top: number
  height: string | undefined
  bottomInset: number
  keyboardOpen: boolean
}

const keyboardListeners = new Set<() => void>()
let keyboardHeight = 0
let cachedRect: ViewportRect | null = null
let accessoryBarHandler: ((visible: boolean) => void) | undefined
let accessoryBarHolders = 0

export function setNativeKeyboardHeight(height: number) {
  keyboardHeight = Math.max(0, height)
  for (const listener of keyboardListeners) listener()
}

export function registerNativeAccessoryBarHandler(handler: ((visible: boolean) => void) | undefined) {
  accessoryBarHandler = handler
  if (handler && accessoryBarHolders > 0) handler(true)
}

export function acquireKeyboardAccessoryBar() {
  accessoryBarHolders += 1
  if (accessoryBarHolders === 1) accessoryBarHandler?.(true)
  let released = false
  return () => {
    if (released) return
    released = true
    accessoryBarHolders = Math.max(0, accessoryBarHolders - 1)
    if (accessoryBarHolders === 0) accessoryBarHandler?.(false)
  }
}

export function subscribeViewport(listener: () => void) {
  const viewport = window.visualViewport
  viewport?.addEventListener('resize', listener)
  viewport?.addEventListener('scroll', listener)
  window.addEventListener('resize', listener)
  keyboardListeners.add(listener)
  return () => {
    keyboardListeners.delete(listener)
    window.removeEventListener('resize', listener)
    viewport?.removeEventListener('resize', listener)
    viewport?.removeEventListener('scroll', listener)
  }
}

function computeViewportRect(): ViewportRect {
  const layoutH = window.innerHeight
  const viewport = window.visualViewport
  if (viewport && viewport.scale > 1.01) {
    if (keyboardHeight === 0) {
      return { top: 0, height: undefined, bottomInset: 0, keyboardOpen: false }
    }
    const native = Math.round(keyboardHeight)
    return {
      top: 0,
      height: Math.max(0, layoutH - native) + 'px',
      bottomInset: native,
      keyboardOpen: true,
    }
  }
  const top = viewport ? Math.max(0, Math.round(viewport.offsetTop)) : 0
  const visualBottom = viewport ? Math.min(layoutH, Math.round(viewport.offsetTop + viewport.height)) : layoutH
  const nativeBottom = keyboardHeight > 0 ? Math.max(0, layoutH - Math.round(keyboardHeight)) : layoutH
  const visibleBottom = Math.min(visualBottom, nativeBottom)
  const bottomInset = Math.max(0, layoutH - visibleBottom)
  const viewportShrink = viewport ? Math.max(0, layoutH - Math.round(viewport.height)) : 0
  return {
    top,
    height: Math.max(0, visibleBottom - top) + 'px',
    bottomInset,
    keyboardOpen: keyboardHeight > 0 || Math.max(bottomInset, viewportShrink) > 120,
  }
}

export function getViewportRect(): ViewportRect {
  const next = computeViewportRect()
  if (
    cachedRect
    && cachedRect.top === next.top
    && cachedRect.height === next.height
    && cachedRect.bottomInset === next.bottomInset
    && cachedRect.keyboardOpen === next.keyboardOpen
  ) {
    return cachedRect
  }
  cachedRect = next
  return cachedRect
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
  const rect = useSyncExternalStore(subscribeViewport, getViewportRect)
  return {
    height: rect.height,
    top: rect.top,
    bottomInset: rect.bottomInset,
    keyboardOpen: rect.keyboardOpen,
    desktop: useSyncExternalStore(subscribeDesktop, () => window.matchMedia(desktop).matches),
    narrowDesktop: useSyncExternalStore(subscribeNarrow, () => window.matchMedia(narrow).matches),
    finePointer: useSyncExternalStore(subscribeFinePointer, () => window.matchMedia(finePointer).matches),
  }
}
