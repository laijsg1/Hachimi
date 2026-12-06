import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { Check, ChevronDown } from 'lucide-react'

type Option = { value: string; name: string }

export function PillSelect({ label, displayLabel = label, value, options, disabled, allowReselect = false, onChange, open: controlledOpen, onOpenChange }: {
  label: string
  displayLabel?: string
  value: string
  options: readonly Option[]
  disabled: boolean
  allowReselect?: boolean
  onChange: (value: string) => void
  open?: boolean
  onOpenChange?: (open: boolean) => void
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const open = controlledOpen ?? uncontrolledOpen
  const setOpen = useCallback((next: boolean) => {
    if (onOpenChange) onOpenChange(next)
    else setUncontrolledOpen(next)
  }, [onOpenChange])
  const host = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const id = useId()
  const visible = open && !disabled
  const selected = options.find((option) => option.value === value)

  useLayoutEffect(() => {
    const menu = list.current
    if (!visible || !menu) return
    menu.style.setProperty('--picker-shift', '0px')
    const rect = menu.getBoundingClientRect()
    const margin = 8
    let shift = 0
    if (rect.right > window.innerWidth - margin) shift = window.innerWidth - margin - rect.right
    if (rect.left + shift < margin) shift += margin - (rect.left + shift)
    if (shift !== 0) menu.style.setProperty('--picker-shift', Math.round(shift) + 'px')
    ;(menu.querySelector<HTMLButtonElement>('[aria-selected="true"]') ?? menu.querySelector('button'))?.focus()
  }, [visible, options])

  useEffect(() => {
    if (!visible) return
    const life = new AbortController()
    document.addEventListener('pointerdown', (event) => {
      if (!(event.target instanceof Node) || host.current?.contains(event.target)) return
      if (event.target instanceof Element && event.target.closest('[data-pill-trigger]')) return
      setOpen(false)
    }, { signal: life.signal })
    return () => life.abort()
  }, [visible, setOpen])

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
      <button type="button" className="config-pill" data-pill-trigger="" ref={trigger} disabled={disabled}
        aria-haspopup="listbox" aria-expanded={visible} aria-controls={id}
        aria-label={label} aria-describedby={id + '-value'} onClick={() => setOpen(!open)}>
        <span>{displayLabel}</span>
        <span id={id + '-value'} className="config-value">{selected?.name ?? value}</span>
        <ChevronDown aria-hidden="true" size={14} />
      </button>
      <ul className="config-options" hidden={!visible} id={id} ref={list} role="listbox" aria-label={label}>
        {options.map((option) => (
          <li key={option.value} role="presentation">
            <button type="button" role="option" aria-selected={option.value === value} tabIndex={-1}
              onClick={() => { close(); if (allowReselect || option.value !== value) onChange(option.value) }}>
              <span>{option.name}</span>
              {option.value === value && <Check aria-hidden="true" size={15} />}
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
