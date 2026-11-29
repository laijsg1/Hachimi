import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent } from 'react'
import { desktopRuntime } from '../native/desktop-runtime.ts'

export type TaskPaneMode = 'balanced' | 'maximized'
const modes: readonly TaskPaneMode[] = ['balanced', 'maximized']
const storageKey = 'hachimi.task-pane'

function preference() {
  try {
    const saved = localStorage.getItem(storageKey)
    if (saved) {
      const [mode, rawRatio] = saved.split(',')
      const ratio = Number(rawRatio)
      const normalized = mode === 'compact' ? 'balanced' : mode
      const match = modes.find((value) => value === normalized)
      if (match && ratio > 0 && ratio <= 0.7) return { mode: match, ratio }
    }
  } catch { return { mode: 'balanced' as const, ratio: 0.5 } }
  return { mode: 'balanced' as const, ratio: 0.5 }
}

export function useTaskPane() {
  const [value, setValue] = useState(preference)
  const stage = useRef<HTMLDivElement>(null)
  const pane = useRef<HTMLElement>(null)
  const grab = useRef<{ x: number; width: number }>(null)

  function change(next: typeof value) {
    setValue(next)
    try { localStorage.setItem(storageKey, next.mode + ',' + next.ratio) } catch { return }
  }

  function resize(size: number) {
    const available = stage.current?.clientWidth ?? 0
    if (available > 0) change({ mode: 'balanced', ratio: Math.min(0.7, Math.max(360, size) / available) })
  }

  return {
    ...value, stage, pane,
    setMode: (mode: TaskPaneMode) => change({ ...value, mode }),
    splitter: {
      onPointerDown(event: PointerEvent<HTMLDivElement>) {
        if (event.button !== 0 || !pane.current) return
        grab.current = { x: event.clientX, width: pane.current.parentElement!.offsetWidth }
        event.currentTarget.setPointerCapture(event.pointerId)
      },
      onPointerMove(event: PointerEvent<HTMLDivElement>) {
        if (grab.current) resize(grab.current.width + grab.current.x - event.clientX)
      },
      onLostPointerCapture() { grab.current = null },
      onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
        if (!pane.current || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
        event.preventDefault()
        resize(pane.current.parentElement!.offsetWidth + (event.key === 'ArrowLeft' ? 24 : -24))
      },
    },
  }
}

export function matchesNewTaskShortcut(
  event: Pick<globalThis.KeyboardEvent, 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'key'>,
  isDesktop: boolean,
) {
  const key = event.key.toLowerCase()
  if (isDesktop) return event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey && key === 'n'
  return (event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && key === 'k'
}

export function useNewTaskShortcut(enabled: boolean, open: () => void) {
  useEffect(() => {
    if (!enabled) return
    function handle(event: globalThis.KeyboardEvent) {
      if (!matchesNewTaskShortcut(event, desktopRuntime().isDesktop)
        || event.isComposing || document.querySelector('dialog:modal')
        || (event.target instanceof Element && event.target.closest('[data-vnc-takeover]'))) return
      event.preventDefault()
      open()
    }
    window.addEventListener('keydown', handle)
    return () => window.removeEventListener('keydown', handle)
  }, [enabled, open])
}
