import { useLayoutEffect, useRef } from 'react'
import type { FormEvent, KeyboardEvent, ReactNode } from 'react'
import { ArrowUp, Plus } from 'lucide-react'
import { attachmentAccept } from './attachment-files.ts'
import { Button } from '../vendor/ui/button.tsx'

type Props = {
  value: string
  onChange: (value: string) => void
  onSend: (text: string) => void
  onFiles?: (files: File[]) => void
  allowEmpty: boolean
  uploading: boolean
  disabled: boolean
  focusOnOpen?: number
  previews?: ReactNode
  controls?: ReactNode
}

export function DotComposerInput({
  value, onChange, onSend, onFiles, allowEmpty, uploading, disabled, previews, controls, focusOnOpen,
}: Props) {
  const composing = useRef(false)
  const input = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    if (focusOnOpen !== undefined) input.current?.focus({ preventScroll: true })
  }, [focusOnOpen])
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
      <div className="composer-line">
        {onFiles && <>
          <input ref={picker} type="file" multiple hidden accept={attachmentAccept}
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
          <textarea ref={input}
            aria-label="任务" dir="auto" rows={1} maxLength={32768}
            placeholder="给 Hachimi 发消息"
            value={value} readOnly={disabled}
            onChange={(event) => onChange(event.currentTarget.value)}
            onCompositionStart={() => { composing.current = true }}
            onCompositionEnd={() => { composing.current = false }}
            onKeyDown={handleEnter}
            onPaste={(event) => {
              if (disabled || !event.clipboardData.files.length) return
              const text = event.clipboardData.getData('text/plain')
              if (text) {
                event.preventDefault()
                const target = event.currentTarget
                const available = target.maxLength - target.value.length + target.selectionEnd - target.selectionStart
                target.setRangeText(text.slice(0, Math.max(0, available)), target.selectionStart, target.selectionEnd, 'end')
                onChange(target.value)
              } else if (onFiles) {
                event.preventDefault()
                onFiles(Array.from(event.clipboardData.files))
              }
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
