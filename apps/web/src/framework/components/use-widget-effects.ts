import { useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'

export function useIsNarrowViewport(breakpointPx = 640): boolean {
  const query = `(max-width: ${breakpointPx - 1}px)`
  const [narrow, setNarrow] = useState(() => (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(query).matches
      : false
  ))

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const media = window.matchMedia(query)
    const update = () => setNarrow(media.matches)
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [query])

  return narrow
}

export function useElementIntersecting(
  ref: RefObject<HTMLElement | null>,
  enabled: boolean,
  rootMargin = '200px',
): boolean {
  const [intersecting, setIntersecting] = useState(!enabled)

  useEffect(() => {
    if (!enabled) {
      setIntersecting(true)
      return
    }
    const element = ref.current
    if (!element) return
    if (typeof IntersectionObserver === 'undefined') {
      setIntersecting(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0]
        if (entry) setIntersecting(entry.isIntersecting)
      },
      { rootMargin },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref, enabled, rootMargin])

  return intersecting
}

export function useDocumentThemeKey(): string {
  const readKey = () => {
    if (typeof document === 'undefined') return 'light'
    return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
  }
  const [themeKey, setThemeKey] = useState(readKey)

  useEffect(() => {
    if (typeof document === 'undefined') return
    const root = document.documentElement
    const sync = () => setThemeKey(root.dataset.theme === 'dark' ? 'dark' : 'light')
    sync()
    if (typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(sync)
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])

  return themeKey
}

export interface AsyncResourceState<T> {
  status: 'idle' | 'loading' | 'ready' | 'error'
  data: T | null
  error: string | null
}

export function useAbortableResource<T>(
  cacheKey: string,
  enabled: boolean,
  reloadToken: number,
  loader: (signal: AbortSignal) => Promise<T>,
  initialData: T | null = null,
): AsyncResourceState<T> {
  const loaderRef = useRef(loader)
  loaderRef.current = loader
  const [state, setState] = useState<AsyncResourceState<T>>(() => (
    initialData !== null
      ? { status: 'ready', data: initialData, error: null }
      : { status: 'idle', data: null, error: null }
  ))

  useEffect(() => {
    if (!enabled) return
    if (initialData !== null && reloadToken === 0) {
      setState({ status: 'ready', data: initialData, error: null })
      return
    }
    const controller = new AbortController()
    setState((prev) => (prev.status === 'ready' && prev.data !== null ? prev : { status: 'loading', data: null, error: null }))
    void loaderRef.current(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) {
          setState({ status: 'ready', data, error: null })
        }
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) {
          const message = failure instanceof Error ? failure.message : String(failure)
          setState({ status: 'error', data: null, error: message })
        }
      },
    )
    return () => controller.abort()
  }, [cacheKey, enabled, reloadToken, initialData])

  return state
}

export function useManagedEffect(effect: () => void | (() => void), deps: readonly unknown[]): void {
  // eslint-disable-next-line react-hooks/exhaustive-deps -- dynamic dependency array forwarded by caller in framework layer
  useEffect(effect, deps)
}
