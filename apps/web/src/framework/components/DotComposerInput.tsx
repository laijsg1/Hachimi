import { useLayoutEffect, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent, ReactNode } from 'react'
import { ArrowUp, Plus, Square } from 'lucide-react'
import { useI18n } from '../i18n/index.ts'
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
  threadCommands?: boolean
  compactDisabledReason?: string
  onStop?: () => void
  stopping?: boolean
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
  previews, controls, focusOnOpen, threadCommands, compactDisabledReason, onStop, stopping,
}: Props) {
  const { t } = useI18n()
  const composing = useRef(false)
  const suppressLineBreak = useRef(false)
  const input = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    if (focusOnOpen !== undefined) input.current?.focus({ preventScroll: true })
  }, [focusOnOpen])
  const picker = useRef<HTMLInputElement>(null)
  const textareaDisabled = disconnected || locked
  const submitting = !textareaDisabled && disabled
  const [focused, setFocused] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const showCommands = threadCommands && focused && !dismissed && value.startsWith('/') && '/compact'.startsWith(value)
  const blockedCommand = threadCommands && compactDisabledReason && /^\/compact(?:\s|$)/u.test(value.trim())
  const showStop = onStop && !value.trim() && !allowEmpty && !uploading
  const canSend = !blockedCommand && !disabled && !uploading && (allowEmpty || Boolean(value.trim()))

  function completeCommand() {
    if (disabled || composing.current || compactDisabledReason) return
    suppressLineBreak.current = true
    onChange('/compact ')
    input.current?.focus({ preventScroll: true })
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canSend || showStop || composing.current) return
    if (isCoarsePointer()) input.current?.blur()
    onSend(value.trim())
  }

  function handleEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    if (event.key === 'Escape' && showCommands) {
      event.preventDefault()
      setDismissed(true)
      return
    }
    if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return
    if (showCommands) {
      event.preventDefault()
      completeCommand()
      return
    }
    if (threadCommands && !blockedCommand && /^\/compact\s*$/u.test(value)) {
      event.preventDefault()
      event.currentTarget.form?.requestSubmit()
      return
    }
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
      {showCommands && (
        <div className="composer-command-menu" role="group" aria-label={t('chat.composer.commandsAria')}>
          <button type="button" disabled={Boolean(compactDisabledReason) || disabled}
            onPointerDown={(event) => { event.preventDefault() }}
            onMouseDown={(event) => { event.preventDefault() }}
            onClick={completeCommand}>
            <strong>/compact</strong><span>{t('chat.composer.compactDesc')}</span>
            {compactDisabledReason && <small>{compactDisabledReason}</small>}
          </button>
        </div>
      )}
      {!showCommands && blockedCommand && <p role="status" className="composer-command-hint">{compactDisabledReason}</p>}
      <div className="composer-line" data-disabled={disconnectedNotice || locked || undefined}>
        {onFiles && <>
          <input ref={picker} type="file" multiple hidden accept={attachmentAccept}
            aria-label={t('chat.composer.selectAttachment')} onChange={(event) => {
              onFiles(Array.from(event.currentTarget.files ?? []))
              event.currentTarget.value = ''
            }} />
          <Button type="button" variant="secondary" size="icon" className="composer-icon"
            title={t('chat.composer.addAttachment')} aria-label={t('chat.composer.addAttachment')} disabled={disabled} onClick={() => picker.current?.click()}>
            <Plus aria-hidden="true" />
          </Button>
        </>}
        <div className="composer-input" data-draft={value}>
          <textarea ref={input}
            aria-label={t('chat.composer.taskAria')} dir="auto" rows={1} maxLength={32768}
            placeholder={disconnectedNotice ? t('chat.composer.placeholderDisconnected') : locked ? t('chat.composer.placeholderCancelled') : t('chat.composer.placeholderDefault')}
            value={value} disabled={textareaDisabled} readOnly={submitting} aria-busy={submitting || undefined}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onChange={(event) => {
              let next = event.currentTarget.value
              if (suppressLineBreak.current && next === '/compact \n') {
                suppressLineBreak.current = false
                next = '/compact '
              }
              if (!disabled) onChange(next)
              if (dismissed) setDismissed(false)
            }}
            onBeforeInput={(event) => {
              const native = event.nativeEvent as InputEvent
              if (suppressLineBreak.current && (native.inputType === 'insertLineBreak' || native.data === '\n' || native.data === '\r')) {
                event.preventDefault()
                suppressLineBreak.current = false
              }
            }}
            onCompositionStart={() => { composing.current = true }}
            onCompositionEnd={() => { composing.current = false }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') suppressLineBreak.current = false
              handleEnter(event)
            }}
            onKeyUp={(event) => {
              if (event.key === 'Enter') suppressLineBreak.current = false
            }}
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
        <Button type={showStop ? 'button' : 'submit'} aria-label={showStop ? (stopping ? t('chat.composer.stopping') : t('chat.composer.stop')) : t('chat.composer.send')}
          onClick={showStop ? onStop : undefined} disabled={showStop ? disabled || stopping : !canSend} size="icon" className="composer-send"
          onMouseDown={(event) => {
            if (!isCoarsePointer() && document.activeElement === input.current) event.preventDefault()
          }}>
          {showStop ? <Square aria-hidden="true" size={14} fill="currentColor" /> : <ArrowUp aria-hidden="true" />}
        </Button>
      </div>
    </form>
  )
}
