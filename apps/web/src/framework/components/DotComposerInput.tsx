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
  disconnected?: boolean
  disconnectedNotice?: boolean
  locked?: boolean
  focusOnOpen?: number
  previews?: ReactNode
  controls?: ReactNode
}

export function shouldIgnorePastedFiles(clipboardData: {
  types: ArrayLike<string>
  files: ArrayLike<File>
  getData: (format: string) => string
}) {
  if (!clipboardData.files.length) return false
  const types = Array.from(clipboardData.types)
  const files = Array.from(clipboardData.files)
  return types.includes('text/plain') && Boolean(clipboardData.getData('text/plain'))
    && types.includes('text/html') && files.every((file) => file.type.startsWith('image/'))
}

function isCoarsePointer() {
  return globalThis.matchMedia?.('(pointer: coarse)').matches === true
}

export function DotComposerInput({
  value, onChange, onSend, onFiles, allowEmpty, uploading, disabled,
  disconnected = disabled, disconnectedNotice = disconnected, locked = false,
  previews, controls, focusOnOpen,
}: Props) {
  const composing = useRef(false)
  const input = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    if (focusOnOpen !== undefined) input.current?.focus({ preventScroll: true })
  }, [focusOnOpen])
  const picker = useRef<HTMLInputElement>(null)
  const textareaDisabled = disconnected || locked
  const submitting = !textareaDisabled && disabled
  const canSend = !disabled && !uploading && (allowEmpty || Boolean(value.trim()))

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canSend || composing.current) return
    if (isCoarsePointer()) input.current?.blur()
    onSend(value.trim())
  }

  function handleEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return
    if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    if (isCoarsePointer()) return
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
      <div className="composer-line" data-disabled={disconnectedNotice || locked || undefined}>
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
            placeholder={disconnectedNotice ? '连接已断开，重连后可继续发送…' : locked ? '该待启动子会话已取消' : '给 Hachimi 发消息'}
            value={value} disabled={textareaDisabled} readOnly={submitting} aria-busy={submitting || undefined}
            onChange={(event) => { if (!disabled) onChange(event.currentTarget.value) }}
            onCompositionStart={() => { composing.current = true }}
            onCompositionEnd={() => { composing.current = false }}
            onKeyDown={handleEnter}
            onPaste={(event) => {
              if (disabled || !event.clipboardData.files.length) return
              if (shouldIgnorePastedFiles(event.clipboardData)) {
                const text = event.clipboardData.getData('text/plain')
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
        <Button type="submit" aria-label="发送" disabled={!canSend} size="icon" className="composer-send"
          onMouseDown={(event) => {
            if (!isCoarsePointer() && document.activeElement === input.current) event.preventDefault()
          }}>
          <ArrowUp aria-hidden="true" />
        </Button>
      </div>
    </form>
  )
}
