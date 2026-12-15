import { useRef, useState } from 'react'
import type { RefObject } from 'react'
import { useI18n } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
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
  const { t } = useI18n()
  const composing = useRef(false)
  const disabledRef = useRef(disabled)
  disabledRef.current = disabled
  const openRef = useRef(open)
  openRef.current = open
  const pasteGenRef = useRef(0)
  const prevDisabledRef = useRef(disabled)
  if (disabled && !prevDisabledRef.current) {
    pasteGenRef.current += 1
  }
  prevDisabledRef.current = disabled
  const [notice, setNotice] = useState<MessageKey | null>(null)

  function focusInput() {
    const target = inputRef.current
    if (target && document.activeElement !== target) target.focus({ preventScroll: true })
  }

  function reset(target: HTMLTextAreaElement) {
    target.value = placeholder
    target.setSelectionRange(1, 1)
  }

  function forward(target: HTMLTextAreaElement) {
    if (disabledRef.current) return
    vncKeys(target.value.replace(placeholder, '')).forEach(sendKey)
    reset(target)
  }

  async function paste() {
    if (disabledRef.current) return
    setNotice(null)
    const gen = pasteGenRef.current
    const input = inputRef.current
    const readText = navigator.clipboard?.readText?.bind(navigator.clipboard)
    if (!readText) {
      if (gen === pasteGenRef.current && !disabledRef.current) {
        setNotice('errors.clipboardReadFailed')
        if (openRef.current && input === inputRef.current) focusInput()
      }
      return
    }
    try {
      const text = await readText()
      if (gen !== pasteGenRef.current || disabledRef.current) return
      if (text) vncKeys(text).forEach(sendKey)
    } catch {
      if (gen === pasteGenRef.current && !disabledRef.current) {
        setNotice('errors.clipboardReadFailed')
      }
    } finally {
      if (gen === pasteGenRef.current && !disabledRef.current && openRef.current && input === inputRef.current) {
        focusInput()
      }
    }
  }

  return <div className="relative flex flex-wrap items-center gap-2 px-3 pb-2" data-vnc-takeover>
    <Button type="button" variant="secondary" size="sm" disabled={disabled} aria-pressed={open}
      onPointerDown={(event) => event.preventDefault()}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        setNotice(null)
        if (open) {
          onOpenChange(false)
          inputRef.current?.blur()
        } else {
          onOpenChange(true)
          focusInput()
        }
      }}>
      {open ? t('desktop.keyboard.hide') : t('desktop.keyboard.show')}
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
      {t('common.paste')}
    </Button>
    {open && <span role="status" className="text-xs text-muted-foreground">{t('desktop.keyboard.openStatus')}</span>}
    {notice && <span role="alert" className="text-xs text-destructive">{t(notice)}</span>}
    <textarea ref={inputRef} className="pointer-events-none absolute left-3 top-0 size-px resize-none opacity-0" aria-label={t('desktop.keyboard.vncAria')}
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
