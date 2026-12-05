import { useRef, useState } from 'react'
import type { RefObject } from 'react'
import { Button } from '../vendor/ui/button.tsx'

const placeholder = '\u200b'
const tab = 0xff09
const backspace = 0xff08
const enter = 0xff0d

export function vncKeys(text: string) {
  return Array.from(text.matchAll(/\r\n|[\s\S]/gu), ([char]) => {
    const point = char.codePointAt(0)!
    return point === 10 || point === 13 ? enter : point <= 0xff ? point : 0x01000000 + point
  })
}

export function scheduleKeyboardFocusRestore(input: { current: HTMLTextAreaElement | null }, isOpen: () => boolean) {
  if (!isOpen()) return
  const restore = () => {
    const target = input.current
    if (!isOpen() || !target) return
    if (document.activeElement !== target) target.focus({ preventScroll: true })
  }
  queueMicrotask(restore)
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore)
}

export function VncKeyboard({ sendKey, disabled, open, onOpenChange, inputRef }: {
  sendKey: (key: number) => void
  disabled: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  inputRef: RefObject<HTMLTextAreaElement | null>
}) {
  const composing = useRef(false)
  const [notice, setNotice] = useState('')

  function focusInput() {
    const target = inputRef.current
    if (target && document.activeElement !== target) target.focus({ preventScroll: true })
  }

  function reset(target: HTMLTextAreaElement) {
    target.value = placeholder
    target.setSelectionRange(1, 1)
  }

  function forward(target: HTMLTextAreaElement) {
    vncKeys(target.value.replace(placeholder, '')).forEach(sendKey)
    reset(target)
  }

  async function paste() {
    setNotice('')
    const input = inputRef.current
    const readText = navigator.clipboard?.readText?.bind(navigator.clipboard)
    if (!readText) {
      setNotice('无法读取剪贴板')
      if (open) focusInput()
      return
    }
    try {
      const text = await readText()
      if (text) vncKeys(text).forEach(sendKey)
    } catch {
      setNotice('无法读取剪贴板')
    } finally {
      if (open && input === inputRef.current) focusInput()
    }
  }

  return <div className="relative flex flex-wrap items-center gap-2 px-3 pb-2" data-vnc-takeover>
    <Button type="button" variant="secondary" size="sm" disabled={disabled} aria-pressed={open}
      onPointerDown={(event) => event.preventDefault()}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        setNotice('')
        if (open) {
          onOpenChange(false)
          inputRef.current?.blur()
        } else {
          onOpenChange(true)
          focusInput()
        }
      }}>
      {open ? '收起键盘' : '唤起键盘'}
    </Button>
    <Button type="button" variant="outline" size="sm" disabled={disabled}
      onPointerDown={(event) => event.preventDefault()}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        sendKey(tab)
        if (open) focusInput()
      }}>
      Tab
    </Button>
    <Button type="button" variant="outline" size="sm" disabled={disabled}
      onPointerDown={(event) => event.preventDefault()}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => void paste()}>
      粘贴
    </Button>
    {open && <span role="status" className="text-xs text-muted-foreground">键盘已唤起</span>}
    {notice && <span role="alert" className="text-xs text-destructive">{notice}</span>}
    <textarea ref={inputRef} className="pointer-events-none absolute left-3 top-0 size-px resize-none opacity-0" aria-label="云电脑键盘"
      data-vnc-keyboard-proxy="true"
      tabIndex={-1} disabled={disabled} autoCapitalize="none" autoCorrect="off" autoComplete="off" spellCheck={false}
      defaultValue={placeholder} onFocus={(event) => reset(event.currentTarget)}
      onCompositionStart={() => { composing.current = true }}
      onCompositionEnd={(event) => { composing.current = false; forward(event.currentTarget) }}
      onKeyDown={(event) => {
        if (composing.current || event.nativeEvent.isComposing) return
        const key = event.key === 'Backspace' ? backspace : event.key === 'Enter' ? enter : event.key === 'Tab' ? tab : undefined
        if (key === undefined) return
        event.preventDefault()
        sendKey(key)
        reset(event.currentTarget)
      }}
      onInput={(event) => {
        if (composing.current) return
        const { inputType } = event.nativeEvent as InputEvent
        if (inputType === 'deleteContentBackward') sendKey(backspace)
        forward(event.currentTarget)
      }} />
  </div>
}
