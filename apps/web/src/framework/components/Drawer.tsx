import { useEffect, useId, useRef } from 'react'
import type { ReactNode } from 'react'
import { X } from 'lucide-react'
import { Button } from '../vendor/ui/button.tsx'

export function Drawer({ title, side, wide, full, inline, onClose, children }: {
  title: string
  side: 'left' | 'right' | 'center'
  wide?: boolean
  full?: boolean
  inline?: boolean
  onClose: () => void
  children: ReactNode
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const heading = useId()

  useEffect(() => {
    const element = dialog.current
    if (inline) element?.show()
    else element?.showModal()
    return () => element?.close()
  }, [inline])

  return (
    <dialog
      className="dot-drawer"
      ref={dialog}
      data-side={side}
      data-wide={wide || undefined}
      data-full={full || undefined}
      data-inline={inline || undefined}
      aria-labelledby={heading}
      onCancel={(event) => { event.preventDefault(); onClose() }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose() }}
    >
      <section className="flex h-full flex-col">
        <header className="flex items-center justify-between gap-4 px-5 py-3">
          <h2 id={heading} className="text-base font-semibold">{title}</h2>
          <Button type="button" variant="ghost" size="icon" className="size-11 rounded-full" aria-label="关闭" onClick={onClose}>
            <X size={19} aria-hidden="true" />
          </Button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
      </section>
    </dialog>
  )
}
