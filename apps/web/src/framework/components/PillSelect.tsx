import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { Check, ChevronDown } from 'lucide-react'

type Option = { value: string; name: string }

export function PillSelect({ label, value, options, disabled, onChange }: {
  label: string
  value: string
  options: readonly Option[]
  disabled: boolean
  onChange: (value: string) => void
}) {
  const [open, setOpen] = useState(false)
  const host = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const id = useId()
  const visible = open && !disabled
  const selected = options.find((option) => option.value === value)

  useLayoutEffect(() => {
    if (visible) {
      (list.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')
        ?? list.current?.querySelector('button'))?.focus()
    }
  }, [visible])

  useEffect(() => {
    if (!visible) return
    const life = new AbortController()
    document.addEventListener('pointerdown', (event) => {
      if (event.target instanceof Node && !host.current?.contains(event.target)) setOpen(false)
    }, { signal: life.signal })
    return () => life.abort()
  }, [visible])

  function close() {
    trigger.current?.focus()
    setOpen(false)
  }

  function keys(event: KeyboardEvent<HTMLDivElement>) {
    const { key } = event
    if (key === 'Escape' && visible) {
      event.preventDefault()
      close()
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return
    event.preventDefault()
    if (!visible) { setOpen(true); return }
    const entries = Array.from(list.current?.querySelectorAll('button') ?? [])
    const index = entries.findIndex((entry) => entry === event.target)
    if (key === 'Home') entries[0]?.focus()
    else if (key === 'End') entries.at(-1)?.focus()
    else entries.at((index + (key === 'ArrowDown' ? 1 : -1) + entries.length) % entries.length)?.focus()
  }

  return (
    <div ref={host} className="config-picker" onKeyDown={keys} onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false)
    }}>
      <button type="button" className="config-pill" ref={trigger} disabled={disabled}
        aria-haspopup="listbox" aria-expanded={visible} aria-controls={id}
        aria-label={label} aria-describedby={id + '-value'} onClick={() => setOpen(!open)}>
        <span>{label}</span>
        <span id={id + '-value'} className="config-value">{selected?.name ?? value}</span>
        <ChevronDown aria-hidden="true" size={14} />
      </button>
      <ul className="config-options" hidden={!visible} id={id} ref={list} role="listbox" aria-label={label}>
        {options.map((option) => (
          <li key={option.value} role="presentation">
            <button type="button" role="option" aria-selected={option.value === value} tabIndex={-1}
              onClick={() => { close(); if (option.value !== value) onChange(option.value) }}>
              <span>{option.name}</span>
              {option.value === value && <Check aria-hidden="true" size={15} />}
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
