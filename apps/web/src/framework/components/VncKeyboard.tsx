import { useRef } from 'react'
import { Button } from '../vendor/ui/button.tsx'

const placeholder = '\u200b'
const backspace = 0xff08
const enter = 0xff0d

export function vncKeys(text: string) {
  return Array.from(text.matchAll(/\r\n|[\s\S]/gu), ([char]) => {
    const point = char.codePointAt(0)!
    return point === 10 || point === 13 ? enter : point <= 0xff ? point : 0x01000000 + point
  })
}

export function VncKeyboard({ sendKey, disabled }: { sendKey: (key: number) => void; disabled: boolean }) {
  const input = useRef<HTMLTextAreaElement>(null)
  const composing = useRef(false)

  function reset(target: HTMLTextAreaElement) {
    target.value = placeholder
    target.setSelectionRange(1, 1)
  }

  function forward(target: HTMLTextAreaElement) {
    vncKeys(target.value.replace(placeholder, '')).forEach(sendKey)
    reset(target)
  }

  return <div className="relative px-3 pb-2" data-vnc-takeover>
    <Button type="button" variant="secondary" size="sm" disabled={disabled} onClick={() => input.current?.focus({ preventScroll: true })}>
      唤起键盘
    </Button>
    <textarea ref={input} className="pointer-events-none absolute left-3 top-0 size-px resize-none opacity-0" aria-label="云电脑键盘"
      tabIndex={-1} disabled={disabled} autoCapitalize="none" autoCorrect="off" autoComplete="off" spellCheck={false}
      defaultValue={placeholder} onFocus={(event) => reset(event.currentTarget)}
      onCompositionStart={() => { composing.current = true }}
      onCompositionEnd={(event) => { composing.current = false; forward(event.currentTarget) }}
      onKeyDown={(event) => {
        if (composing.current || event.nativeEvent.isComposing) return
        const key = event.key === 'Backspace' ? backspace : event.key === 'Enter' ? enter : undefined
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
