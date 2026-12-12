import { AlertCircle, ArrowUpRight, Check, CornerDownRight, ExternalLink as ExternalLinkIcon, Send, X } from 'lucide-react'
import { memo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { CardAction, CardActionVariant, MessageCard, MessageCardState } from '@hachimi/protocol'
import { useI18n } from '../framework/i18n/index.ts'
import { openExternalUrl } from '../framework/native/external-url.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import '../rich-reply.css'
import { AssistantMarkdown } from './AssistantMarkdown.tsx'

export interface ChoiceCardProps {
  messageId: string
  card: MessageCard
  state?: MessageCardState
  hideSourceThreadId?: string
  onReply?: () => void
}

function resolveEffectiveState(
  propState?: MessageCardState,
  localState?: MessageCardState,
): MessageCardState | undefined {
  if (!propState) return localState
  if (!localState) return propState
  if (localState.revision !== propState.revision) {
    return localState.revision > propState.revision ? localState : propState
  }
  return localState.updatedAtMs > propState.updatedAtMs ? localState : propState
}

function summarizeResponse(card: MessageCard, state: MessageCardState): string {
  const response = state.response
  if (!response) return ''
  if (response.summary.trim()) return response.summary.trim()
  const parts: string[] = []
  if (response.optionIds?.length && card.choice) {
    const byId = new Map(card.choice.options.map((opt) => [opt.id, opt.label]))
    for (const id of response.optionIds) {
      parts.push(byId.get(id) ?? id)
    }
  }
  if (response.actionId && card.actions) {
    const action = card.actions.find((item) => item.id === response.actionId)
    if (action) parts.push(action.label)
  }
  if (response.otherText) parts.push(response.otherText)
  return parts.join(', ')
}

function buttonVariantFor(variant?: CardActionVariant): 'default' | 'secondary' | 'ghost' | 'outline' {
  if (variant === 'primary') return 'default'
  if (variant === 'ghost') return 'ghost'
  if (variant === 'secondary') return 'secondary'
  return 'outline'
}

export const ChoiceCard = memo(function ChoiceCard({
  messageId,
  card,
  state,
  hideSourceThreadId,
  onReply,
}: ChoiceCardProps) {
  const { t } = useI18n()
  const [localState, setLocalState] = useState<MessageCardState | undefined>(undefined)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [otherOpen, setOtherOpen] = useState(false)
  const [otherText, setOtherText] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [conflictNotice, setConflictNotice] = useState<'other_device' | 'stale' | null>(null)
  const attemptRef = useRef<{ key: string; clientRequestId: string } | null>(null)

  const effectiveState = resolveEffectiveState(state, localState)
  const isStateful = Boolean(effectiveState || card.choice || card.actions?.some((action) => action.kind === 'reply'))
  const effectiveStatus = effectiveState?.status ?? (isStateful ? 'open' : undefined)
  const isOpen = effectiveStatus === undefined || effectiveStatus === 'open'
  const isSubsessionCard = card.source?.kind === 'thread'
  const useInlineOther = isSubsessionCard || !onReply

  async function submitCardResponse(payload: {
    optionIds?: string[]
    actionId?: string
    otherText?: string
  }) {
    if (submitting || !isOpen) return
    const expectedRevision = effectiveState?.revision ?? 1
    const attemptKey = JSON.stringify({ messageId, cardId: card.id, expectedRevision, ...payload })
    const clientRequestId = attemptRef.current?.key === attemptKey
      ? attemptRef.current.clientRequestId
      : crypto.randomUUID()
    attemptRef.current = { key: attemptKey, clientRequestId }

    setSubmitting(true)
    setSubmitError(null)
    setConflictNotice(null)
    try {
      const result = await conversationActions.respondCard({
        messageId,
        cardId: card.id,
        clientRequestId,
        expectedRevision,
        ...payload,
      })
      if (result.ok) {
        attemptRef.current = null
        setLocalState(result.response.cardState)
        setOtherOpen(false)
        setOtherText('')
        return
      }
      if (result.conflict) {
        attemptRef.current = null
        setLocalState(result.cardState)
        setConflictNotice(
          result.code === 'thread_stale' || result.cardState.status === 'stale'
            ? 'stale'
            : 'other_device',
        )
        return
      }
      setSubmitError(result.error)
    } catch {
      setSubmitError(t('chat.card.submitFailed'))
    } finally {
      setSubmitting(false)
    }
  }

  function toggleMultiOption(optionId: string) {
    if (submitting || !isOpen) return
    setSelectedIds((prev) => (
      prev.includes(optionId) ? prev.filter((id) => id !== optionId) : [...prev, optionId]
    ))
  }

  function handleMultiSubmit() {
    const trimmedOther = otherText.trim()
    if (!selectedIds.length && !trimmedOther) return
    void submitCardResponse({
      ...(selectedIds.length ? { optionIds: selectedIds } : {}),
      ...(trimmedOther ? { otherText: trimmedOther } : {}),
    })
  }

  function handleInlineOtherSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const trimmed = otherText.trim()
    if (!trimmed) return
    if (card.choice?.mode === 'multi') {
      handleMultiSubmit()
    } else {
      void submitCardResponse({ otherText: trimmed })
    }
  }

  async function handleAction(action: CardAction) {
    if (action.kind === 'open_thread') {
      conversationActions.openThread(action.threadSessionId)
      return
    }
    if (action.kind === 'open_url') {
      void openExternalUrl(action.url).catch(() => undefined)
      return
    }
    if (effectiveState) {
      await submitCardResponse({ actionId: action.id })
      return
    }
    if (submitting) return
    setSubmitting(true)
    setSubmitError(null)
    try {
      await conversationActions.send({ text: action.text, replyToMessageId: messageId })
    } catch {
      setSubmitError(t('chat.card.submitFailed'))
    } finally {
      setSubmitting(false)
    }
  }

  const visibleActions = card.actions?.filter((action) => (
    isOpen ? true : action.kind !== 'reply'
  ))
  const submittedSummary = effectiveState && effectiveStatus === 'submitted'
    ? summarizeResponse(card, effectiveState)
    : ''

  return (
    <section
      className="choice-card"
      data-card-id={card.id}
      data-status={effectiveStatus ?? 'static'}
      aria-label={card.title || t('chat.card.ariaLabel')}
    >
      {card.source?.kind === 'thread' && card.source.sessionId !== hideSourceThreadId && (
        <button
          type="button"
          className="choice-card-source"
          aria-label={t('tasks.thread.viewAria', { title: card.source.title })}
          onClick={() => conversationActions.openThread(card.source!.sessionId)}
        >
          <CornerDownRight size={12} aria-hidden="true" className="shrink-0 opacity-75" />
          <span className="min-w-0 truncate">{card.source.title}</span>
          {(card.source.repoName || card.source.branchLabel) && (
            <span className="choice-card-source-meta truncate">
              {[card.source.repoName, card.source.branchLabel].filter(Boolean).join(' · ')}
            </span>
          )}
          <ArrowUpRight size={13} aria-hidden="true" className="shrink-0 opacity-75" />
        </button>
      )}

      {card.title && <h4 className="choice-card-title">{card.title}</h4>}

      {card.body && (
        <div className="choice-card-body">
          <AssistantMarkdown text={card.body} />
        </div>
      )}

      {card.fields && card.fields.length > 0 && (
        <dl className="choice-card-fields">
          {card.fields.map((field, index) => (
            <div key={`${field.label}:${index}`} className="choice-card-field">
              <dt>{field.label}</dt>
              <dd>{field.value}</dd>
            </div>
          ))}
        </dl>
      )}

      {effectiveStatus === 'submitted' && (
        <div className="choice-card-status-pill" data-status="submitted" role="status">
          <span className="choice-card-status-main">
            <Check size={14} aria-hidden="true" className="shrink-0" />
            <span>
              {conflictNotice === 'other_device'
                ? t('chat.card.selectedOtherDevice', { summary: submittedSummary })
                : t('chat.card.selectedSummary', { summary: submittedSummary })}
            </span>
          </span>
        </div>
      )}

      {effectiveStatus === 'stale' && (
        <div className="choice-card-status-pill" data-status="stale" role="status">
          <span className="choice-card-status-main">
            <AlertCircle size={14} aria-hidden="true" className="shrink-0" />
            <span>{t('chat.card.staleNotice')}</span>
          </span>
          {card.source?.sessionId && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => conversationActions.openThread(card.source!.sessionId)}
            >
              <span>{t('chat.card.openThread')}</span>
              <ArrowUpRight size={13} aria-hidden="true" />
            </Button>
          )}
        </div>
      )}

      {card.choice && isOpen && (
        <div className="choice-card-options" role={card.choice.mode === 'multi' ? 'group' : undefined}>
          {card.choice.options.map((option) => {
            const isMulti = card.choice!.mode === 'multi'
            const isSelected = isMulti && selectedIds.includes(option.id)
            return (
              <button
                key={option.id}
                type="button"
                role={isMulti ? 'checkbox' : undefined}
                aria-checked={isMulti ? isSelected : undefined}
                className="choice-card-option"
                data-selected={isSelected ? 'true' : undefined}
                disabled={submitting}
                onClick={() => {
                  if (isMulti) toggleMultiOption(option.id)
                  else void submitCardResponse({ optionIds: [option.id] })
                }}
              >
                {isMulti && (
                  <span className="choice-card-option-check" aria-hidden="true">
                    {isSelected && <Check size={12} strokeWidth={2.5} />}
                  </span>
                )}
                <span className="choice-card-option-content">
                  <span className="choice-card-option-header">
                    <span className="choice-card-option-label">{option.label}</span>
                    {option.recommended && (
                      <span className="choice-card-recommended">{t('chat.card.recommended')}</span>
                    )}
                  </span>
                  {option.description && (
                    <span className="choice-card-option-desc">{option.description}</span>
                  )}
                </span>
              </button>
            )
          })}

          {card.choice.allowOther && !otherOpen && (
            <button
              type="button"
              className="choice-card-option"
              disabled={submitting}
              onClick={() => {
                if (useInlineOther) setOtherOpen(true)
                else onReply?.()
              }}
            >
              <span className="choice-card-option-content">
                <span className="choice-card-option-label">{t('chat.card.other')}</span>
              </span>
            </button>
          )}

          {card.choice.allowOther && otherOpen && (
            <form className="choice-card-other-row" onSubmit={handleInlineOtherSubmit}>
              <input
                type="text"
                className="choice-card-other-input"
                value={otherText}
                disabled={submitting}
                autoFocus
                placeholder={t('chat.card.otherPlaceholder')}
                aria-label={t('chat.card.otherPlaceholder')}
                onChange={(event) => setOtherText(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    setOtherOpen(false)
                    setOtherText('')
                  }
                }}
              />
              {card.choice.mode === 'single' && (
                <Button
                  type="submit"
                  size="sm"
                  disabled={submitting || !otherText.trim()}
                >
                  <Send size={13} aria-hidden="true" />
                  <span>{submitting ? t('chat.card.submitting') : t('chat.card.otherSend')}</span>
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-8 shrink-0"
                disabled={submitting}
                aria-label={t('common.cancel')}
                title={t('common.cancel')}
                onClick={() => {
                  setOtherOpen(false)
                  setOtherText('')
                }}
              >
                <X size={14} aria-hidden="true" />
              </Button>
            </form>
          )}

          {card.choice.mode === 'multi' && (
            <div className="choice-card-footer">
              <Button
                type="button"
                size="sm"
                disabled={submitting || (selectedIds.length === 0 && !otherText.trim())}
                onClick={handleMultiSubmit}
              >
                {submitting ? t('chat.card.submitting') : (card.choice.submitLabel || t('chat.card.submit'))}
              </Button>
            </div>
          )}
        </div>
      )}

      {visibleActions && visibleActions.length > 0 && (
        <div className="choice-card-actions">
          {visibleActions.map((action) => (
            <Button
              key={action.id}
              type="button"
              size="sm"
              variant={buttonVariantFor(action.variant)}
              disabled={action.kind === 'reply' && submitting}
              onClick={() => void handleAction(action)}
            >
              <span>{action.label}</span>
              {action.kind === 'open_thread' && <ArrowUpRight size={13} aria-hidden="true" />}
              {action.kind === 'open_url' && <ExternalLinkIcon size={13} aria-hidden="true" />}
            </Button>
          ))}
        </div>
      )}

      {submitError && (
        <p role="alert" className="choice-card-error">{submitError}</p>
      )}
    </section>
  )
})
