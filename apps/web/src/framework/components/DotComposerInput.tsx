import { useRef } from 'react'
import type { FormEvent, KeyboardEvent } from 'react'
import { ArrowUp } from 'lucide-react'
import { Button } from '../vendor/ui/button.tsx'

type Props = {
  value: string
  onChange: (value: string) => void
  onSend: (text: string) => void
  disabled: boolean
}

export function DotComposerInput({ value, onChange, onSend, disabled }: Props) {
  const composing = useRef(false)

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const text = value.trim()
    if (disabled || composing.current || !text) return
    onSend(text)
  }

  function handleEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return
    if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    event.preventDefault()
    event.currentTarget.form?.requestSubmit()
  }

  return (
    <form className="dot-composer flex items-end gap-2 rounded-[1.75rem] border border-input bg-card p-2" onSubmit={submit}>
      <textarea
        aria-label="任务"
        className="max-h-36 min-h-11 min-w-0 flex-1 resize-none rounded-2xl bg-transparent px-3 py-2.5 text-base leading-6 outline-none placeholder:text-muted-foreground"
        rows={2}
        maxLength={32768}
        placeholder="告诉 Dot 你想做什么"
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        onCompositionStart={() => { composing.current = true }}
        onCompositionEnd={() => { composing.current = false }}
        onKeyDown={handleEnter}
      />
      <Button
        type="submit"
        aria-label="发送"
        disabled={disabled || value.trim() === ''}
        size="icon"
        className="size-11 shrink-0 rounded-full"
      >
        <ArrowUp className="size-5" aria-hidden="true" />
      </Button>
    </form>
  )
}
