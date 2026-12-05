import { useLayoutEffect, useId } from 'react'
import type { ReactNode } from 'react'
import { X } from 'lucide-react'
import { useEdgeBack } from './use-edge-back.ts'
import { useAppViewport } from './viewport.ts'
import { Button } from '../vendor/ui/button.tsx'

export function Drawer({ title, side, full, inline, sidebar, contentKey, onClose, children, swipeToClose }: {
  title: string
  side: 'right' | 'center' | 'bottom'
  full?: boolean
  inline?: boolean
  sidebar?: ReactNode
  contentKey?: string
  swipeToClose?: boolean
  onClose: () => void
  children: ReactNode
}) {
  const { desktop } = useAppViewport()
  const dialog = useEdgeBack<HTMLDialogElement>(Boolean(swipeToClose && !desktop), onClose, 'close-right')
  const heading = useId()

  useLayoutEffect(() => {
    const element = dialog.current
    const opener = document.activeElement
    if (inline) element?.show()
    else {
      element?.showModal()
      const initialFocus = element?.querySelector<HTMLElement>('[data-dialog-initial-focus]')
      if (initialFocus) initialFocus.focus({ preventScroll: true })
      else element?.focus({ preventScroll: true })
    }
    return () => {
      element?.close()
      if (!inline && opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true })
    }
  }, [dialog, inline])

  return (
    <dialog
      className="dot-drawer"
      ref={dialog}
      tabIndex={-1}
      data-side={side}
      data-full={full || undefined}
      data-sidebar={sidebar ? true : undefined}
      data-inline={inline || undefined}
      data-swipe-to-close={swipeToClose || undefined}
      aria-labelledby={heading}
      onCancel={(event) => { event.preventDefault(); onClose() }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose() }}
    >
      <section className="drawer-layout flex h-full flex-col">
        {sidebar}
        <header className="drawer-header flex items-center justify-between gap-4 px-5 py-3">
          <h2 id={heading} className="text-base font-semibold">{title}</h2>
          <Button type="button" variant="ghost" size="icon" className="drawer-close size-11 rounded-full" aria-label="关闭" onClick={onClose}>
            <X size={16} strokeWidth={1.75} aria-hidden="true" />
          </Button>
        </header>
        <div key={contentKey} className="drawer-content min-h-0 min-w-0 flex-1 overflow-y-auto">{children}</div>
      </section>
    </dialog>
  )
}
