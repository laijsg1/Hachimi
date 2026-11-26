import { useRef } from 'react'
import type { FormEvent, KeyboardEvent, ReactNode } from 'react'
import { ArrowUp, Paperclip } from 'lucide-react'
import { Button } from '../vendor/ui/button.tsx'

type Props = {
  value: string
  onChange: (value: string) => void
  onSend: (text: string) => void
  onFiles?: (files: File[]) => void
  allowEmpty: boolean
  uploading: boolean
  disabled: boolean
  previews?: ReactNode
  controls?: ReactNode
}

export function DotComposerInput({
  value, onChange, onSend, onFiles, allowEmpty, uploading, disabled, previews, controls,
}: Props) {
  const composing = useRef(false)
  const picker = useRef<HTMLInputElement>(null)
  const canSend = !disabled && !uploading && (allowEmpty || Boolean(value.trim()))

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canSend || composing.current) return
    onSend(value.trim())
  }

  function handleEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return
    if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    event.preventDefault()
    event.currentTarget.form?.requestSubmit()
  }

  return (
    <form className="dot-composer rounded-3xl border border-input bg-card p-2" onSubmit={submit}
      onDragOver={(event) => {
        if (onFiles && event.dataTransfer.types.includes('Files')) event.preventDefault()
      }}
      onDrop={(event) => {
        if (!onFiles || !event.dataTransfer.files.length) return
        event.preventDefault()
        if (!disabled) onFiles(Array.from(event.dataTransfer.files))
      }}>
      {previews}
      <textarea
        aria-label="任务" dir="auto"
        className="block max-h-36 min-h-11 w-full resize-none rounded-xl bg-transparent px-3 py-2.5 text-base leading-6 placeholder:text-muted-foreground"
        rows={2}
        maxLength={32768}
        placeholder="输入消息或描述任务"
        value={value}
        readOnly={disabled}
        onChange={(event) => onChange(event.currentTarget.value)}
        onCompositionStart={() => { composing.current = true }}
        onCompositionEnd={() => { composing.current = false }}
        onKeyDown={handleEnter}
        onPaste={(event) => {
          if (disabled || !onFiles || !event.clipboardData.files.length) return
          event.preventDefault()
          onFiles(Array.from(event.clipboardData.files))
        }}
      />
      <div className="flex items-end justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          {onFiles && <>
            <input ref={picker} type="file" multiple hidden accept=".png,.jpg,.jpeg,.gif,.webp,.txt,.md,.json"
              aria-label="选择附件" onChange={(event) => {
                onFiles(Array.from(event.currentTarget.files ?? []))
                event.currentTarget.value = ''
              }} />
            <Button type="button" variant="ghost" size="icon" className="workbench-icon"
              title="添加附件" aria-label="添加附件" disabled={disabled} onClick={() => picker.current?.click()}>
              <Paperclip aria-hidden="true" />
            </Button>
          </>}
          {controls}
        </div>
        <Button type="submit" aria-label="发送" disabled={!canSend} size="icon" className="workbench-icon">
          <ArrowUp aria-hidden="true" />
        </Button>
      </div>
    </form>
  )
}
