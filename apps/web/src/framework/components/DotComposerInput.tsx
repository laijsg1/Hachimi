import { useRef } from 'react'
import type { FormEvent, KeyboardEvent, ReactNode } from 'react'
import { ArrowUp, Plus } from 'lucide-react'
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
  options?: ReactNode
  controls?: ReactNode
}

export function DotComposerInput({
  value, onChange, onSend, onFiles, allowEmpty, uploading, disabled, previews, options, controls,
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
    <form className="dot-composer" onSubmit={submit}
      onDragOver={(event) => {
        if (onFiles && event.dataTransfer.types.includes('Files')) event.preventDefault()
      }}
      onDrop={(event) => {
        if (!onFiles || !event.dataTransfer.files.length) return
        event.preventDefault()
        if (!disabled) onFiles(Array.from(event.dataTransfer.files))
      }}>
      {previews}
      {options}
      <div className="composer-line">
        {onFiles && <>
          <input ref={picker} type="file" multiple hidden accept=".png,.jpg,.jpeg,.gif,.webp,.txt,.md,.json"
            aria-label="选择附件" onChange={(event) => {
              onFiles(Array.from(event.currentTarget.files ?? []))
              event.currentTarget.value = ''
            }} />
          <Button type="button" variant="secondary" size="icon" className="composer-icon"
            title="添加附件" aria-label="添加附件" disabled={disabled} onClick={() => picker.current?.click()}>
            <Plus aria-hidden="true" />
          </Button>
        </>}
        <div className="composer-input" data-draft={value}>
          <textarea
            aria-label="任务" dir="auto" rows={1} maxLength={32768}
            placeholder="给 Hachimi 发消息"
            value={value} readOnly={disabled}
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
        </div>
        {controls}
        <Button type="submit" aria-label="发送" disabled={!canSend} size="icon" className="composer-send">
          <ArrowUp aria-hidden="true" />
        </Button>
      </div>
    </form>
  )
}
