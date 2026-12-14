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
  const wasVisibleRef = useRef(false)
  const menuOwnedFocusRef = useRef(false)
  const id = useId()
  const visible = open && !disabled
  const selected = options.find((option) => option.value === value)

  const reposition = useCallback(() => {
    const menu = list.current
    if (!menu || menu.hidden) return
    menu.style.setProperty('--picker-shift', '0px')
    const rect = menu.getBoundingClientRect()
    const margin = 8
    const boundary = host.current?.closest<HTMLElement>('[data-popover-boundary]')
    const boundaryRect = boundary?.getBoundingClientRect()
    const minLeft = boundaryRect && boundaryRect.width > 0 ? boundaryRect.left + margin : margin
    const maxRight = boundaryRect && boundaryRect.width > 0 ? boundaryRect.right - margin : window.innerWidth - margin
    let shift = 0
    if (rect.right > maxRight) shift = maxRight - rect.right
    if (rect.left + shift < minLeft) shift += minLeft - (rect.left + shift)
    menu.style.setProperty('--picker-shift', shift === 0 ? '0px' : Math.round(shift) + 'px')
  }, [])

  useLayoutEffect(() => {
    const menu = list.current
    if (!visible || !menu) {
      wasVisibleRef.current = false
      menuOwnedFocusRef.current = false
      menu?.style.removeProperty('--picker-shift')
      return
    }
    reposition()
    if (!wasVisibleRef.current) {
      wasVisibleRef.current = true
      const initial = menu.querySelector<HTMLButtonElement>('[aria-selected="true"]') ?? menu.querySelector('button')
      initial?.focus()
      menuOwnedFocusRef.current = Boolean(document.activeElement && menu.contains(document.activeElement))
      return
    }
    const active = document.activeElement
    if (active && menu.contains(active)) {
      menuOwnedFocusRef.current = true
      return
    }
    const lostFocusToRemoval = !active || active === document.body || active === document.documentElement || !active.isConnected
    if (menuOwnedFocusRef.current && lostFocusToRemoval) {
      const fallback = menu.querySelector<HTMLButtonElement>('[aria-selected="true"]') ?? menu.querySelector('button')
      if (fallback) {
        fallback.focus()
        menuOwnedFocusRef.current = Boolean(document.activeElement && menu.contains(document.activeElement))
      } else {
        menuOwnedFocusRef.current = false
        trigger.current?.focus()
        setOpen(false)
      }
    }
  }, [visible, options, reposition, setOpen])

  useEffect(() => {
    if (!visible) return
    const life = new AbortController()
    const { signal } = life
    document.addEventListener('pointerdown', (event) => {
      if (!(event.target instanceof Node) || host.current?.contains(event.target)) return
      if (event.target instanceof Element && event.target.closest('[data-pill-trigger]')) return
      setOpen(false)
    }, { signal })
    window.addEventListener('resize', reposition, { signal })
    window.visualViewport?.addEventListener('resize', reposition, { signal })
    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => reposition())
      if (list.current) observer.observe(list.current)
      if (host.current) observer.observe(host.current)
      const boundary = host.current?.closest<HTMLElement>('[data-popover-boundary]')
      if (boundary) observer.observe(boundary)
    }
    return () => {
      life.abort()
      observer?.disconnect()
    }
  }, [visible, setOpen, reposition])

  function close() {
    menuOwnedFocusRef.current = false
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
      if (!event.currentTarget.contains(event.relatedTarget)) {
        menuOwnedFocusRef.current = false
        setOpen(false)
      }
    }}>
      <button type="button" className="config-pill" data-pill-trigger="" ref={trigger} disabled={disabled}
        aria-haspopup="listbox" aria-expanded={visible} aria-controls={id}
        aria-label={label} aria-describedby={id + '-value'}
        onFocus={() => { menuOwnedFocusRef.current = false }}
        onClick={() => setOpen(!open)}>
        <span>{displayLabel}</span>
        <span id={id + '-value'} className="config-value">{selected?.name ?? value}</span>
        <ChevronDown aria-hidden="true" size={14} />
      </button>
      <ul className="config-options" hidden={!visible} id={id} ref={list} role="listbox" aria-label={label}
        onFocus={() => { menuOwnedFocusRef.current = true }}>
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
