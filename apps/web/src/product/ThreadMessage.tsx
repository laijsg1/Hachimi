import { ArrowUpRight, Check, Copy, CornerDownRight, Download, GitBranch, Reply, Volume2, VolumeX } from 'lucide-react'
// eslint-disable-next-line hachimi/no-product-effect -- clear 1800ms copy status timer on unmount
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import { canReplyToMessage, replyPreview } from '@hachimi/protocol'
import type { Attachment, MessageV2, ReplyToSummary } from '@hachimi/protocol'
import { copyText } from '../framework/components/clipboard.ts'
import { ContextMenu } from '../framework/components/ContextMenu.tsx'
import type { ContextMenuItem } from '../framework/components/ContextMenu.tsx'
import { translateReceiptText, translateReplyPreviewText, translateSystemNoticeText, useI18n } from '../framework/i18n/index.ts'
import { useAttachmentPreview } from '../framework/sync/use-attachments.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import { useDownload } from '../framework/sync/use-download.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { AssistantMarkdown, extractInlineImageAttachmentIds } from './AssistantMarkdown.tsx'
import { AmbientAlertCard } from './AmbientAlertCard.tsx'
import { AttachmentLightbox } from './AttachmentLightbox.tsx'
import { ChoiceCard } from './ChoiceCard.tsx'
import { TurnSteps } from './TurnSteps.tsx'
import { itemKindLabelKeys } from './TaskThreadItemsPanel.tsx'
import { TaskThreadAnchorCard } from './TaskThreadAnchorCard.tsx'
import { TaskThreadCheckinCard } from './TaskThreadCheckinCard.tsx'
import { PixelArt } from './pixel-art/PixelArt.tsx'

function hasLocalSelection(container: HTMLElement): boolean {
  const selection = window.getSelection()
  if (!selection || !selection.toString().trim() || selection.rangeCount === 0) return false
  const anchorNode = selection.anchorNode
  const focusNode = selection.focusNode
  return Boolean((anchorNode && container.contains(anchorNode)) || (focusNode && container.contains(focusNode)))
}

function AttachmentTile({ attachment, version, onDownload }: {
  attachment: Attachment
  version: number
  onDownload: (attachment: Attachment) => Promise<void>
}) {
  const { t } = useI18n()
  const [zoom, setZoom] = useState(false)
  const { host, url, loading } = useAttachmentPreview(version, attachment, zoom)
  return (
    <div ref={host} className="thread-file">
      {url ? (
        <button type="button" className="thread-thumbnail-trigger" aria-label={t('chat.message.zoom', { name: attachment.name })}
          onClick={() => setZoom(true)}><img src={url} alt={attachment.name} className="thread-thumbnail" /></button>
      ) : loading && (
        <div role="status" aria-label={t('chat.message.loadingPreview', { name: attachment.name })} className="thread-thumbnail-placeholder">
          {t('chat.message.loadingImage')}
        </div>
      )}
      {zoom && url && <AttachmentLightbox url={url} name={attachment.name} onClose={() => setZoom(false)} />}
      <Button type="button" variant="ghost" size={url ? 'sm' : 'default'}
        className={url ? 'h-7 max-w-full justify-start gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground' : 'max-w-full justify-start'}
        onClick={() => void onDownload(attachment)}
        aria-label={t('chat.message.download', { name: attachment.name })}>
        <Download aria-hidden="true" className={url ? 'size-3.5 shrink-0' : undefined} /><span className="truncate">{attachment.name}</span>
      </Button>
    </div>
  )
}

export const ThreadMessage = memo(function ThreadMessage({ message, replyTargetMessage, showSteps, version, speaking, speak, stopSpeaking, onReply, onFork }: {
  showSteps?: boolean
  message: MessageV2
  replyTargetMessage?: Pick<MessageV2, 'ambientAlert'>
  version: number
  speaking: boolean
  speak?: (id: string, text: string) => void
  stopSpeaking?: () => void
  onReply: (reply: ReplyToSummary) => void
  onFork?: (id: string) => void
}) {
  const { t, locale } = useI18n()
  const download = useDownload(version)
  const [copyStatus, setCopyStatus] = useState<'copied' | 'copyFailed' | null>(null)
  const copyTimerRef = useRef<number | null>(null)
  const [contextMenu, setContextMenu] = useState<{ anchor: { x: number; y: number }; stepText?: string } | null>(null)
  const closeContextMenu = useCallback(() => setContextMenu(null), [])

  useEffect(() => () => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = null
    }
  }, [])

  const { text, attachments, role, kind } = message
  const displayText = kind === 'receipt'
    ? translateReceiptText(text, locale)
    : kind === 'system_notice'
      ? translateSystemNoticeText(text, locale)
      : text
  const isAutoReply = role === 'system' && !kind && Boolean(message.autoReply)
  const isCompactCommand = Boolean(
    showSteps
    && message.turnId
    && role === 'system'
    && !kind
    && !message.autoReply
    && message.localId !== 'start:' + message.sessionId
    && /^\/compact(?:\s|$)/u.test(text.trim()),
  )
  const notice = !isAutoReply && (role === 'system' || kind === 'system_notice')
  const user = !notice && !isAutoReply && role === 'user'
  const canReply = canReplyToMessage(message) && (role === 'user' || role === 'assistant')
  const rendersMarkdown = !isAutoReply
    && kind !== 'scheduled_reminder'
    && !(role === 'assistant' && !kind && Boolean(message.ambientAlert))
    && !isCompactCommand
    && !notice
    && !user
  const inlineImageIds = useMemo(
    () => (rendersMarkdown ? extractInlineImageAttachmentIds(text, attachments) : new Set<string>()),
    [rendersMarkdown, text, attachments],
  )
  const bottomAttachments = useMemo(
    () => (inlineImageIds.size ? attachments.filter((attachment) => !inlineImageIds.has(attachment.id)) : attachments),
    [attachments, inlineImageIds],
  )
  const steps = useMemo(
    () => (showSteps && (role === 'assistant' || kind === 'system_notice')
      ? message.steps?.filter((step) => step.text.trim().length > 0)
      : undefined),
    [showSteps, role, kind, message.steps],
  )
  const variant = isCompactCommand ? 'user' : isAutoReply ? 'auto-reply' : kind === 'scheduled_reminder' ? 'reminder' : notice ? 'notice' : user ? 'user' : 'assistant'

  const handleStepContextMenu = useCallback((event: MouseEvent<HTMLElement>, stepText: string) => {
    if (event.target instanceof Element && event.target.closest('a, input, textarea, select')) return
    if (hasLocalSelection(event.currentTarget)) return
    event.preventDefault()
    setContextMenu({ anchor: { x: event.clientX, y: event.clientY }, stepText })
  }, [])

  if (kind === 'task_thread_anchor' && message.taskThread) return <TaskThreadAnchorCard thread={message.taskThread} />
  if (kind === 'system_notice' && message.threadCheckin) return <TaskThreadCheckinCard checkin={message.threadCheckin} />
  const threadCheckin = role === 'assistant' && !kind ? message.threadCheckin : undefined

  const hasActions = Boolean(onFork || canReply || (text && !notice && kind !== 'receipt'))

  function triggerReply() {
    if (role !== 'user' && role !== 'assistant') return
    onReply({
      id: message.id,
      role,
      turnId: message.turnId,
      previewText: replyPreview(text)
        || replyPreview(message.cards?.[0]?.title ?? '')
        || replyPreview(attachments.map(({ name }) => name).join(t('common.listSeparator'))),
    })
  }

  async function triggerCopy(value = text) {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = null
    }
    try {
      await copyText(value)
      setCopyStatus('copied')
    } catch {
      setCopyStatus('copyFailed')
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null
      setCopyStatus(null)
    }, 1800)
  }

  const contextItems: ContextMenuItem[] = contextMenu ? [
    ...(canReply ? [{
      id: 'reply',
      label: t('chat.message.reply'),
      icon: <Reply size={14} strokeWidth={1.65} aria-hidden="true" />,
      onSelect: triggerReply,
    }] : []),
    ...(contextMenu.stepText ? [{
      id: 'copy-step',
      label: t('chat.message.copyStep'),
      icon: <Copy size={14} strokeWidth={1.65} aria-hidden="true" />,
      onSelect: () => { void triggerCopy(contextMenu.stepText) },
    }] : []),
    ...(displayText ? [{
      id: 'copy',
      label: contextMenu.stepText ? t('chat.message.copyFull') : t('chat.message.copy'),
      icon: <Copy size={14} strokeWidth={1.65} aria-hidden="true" />,
      onSelect: () => { void triggerCopy(displayText) },
    }] : []),
    ...(text && role === 'assistant' && speak ? [{
      id: 'speak',
      label: speaking ? t('chat.message.stopSpeaking') : t('chat.message.speak'),
      icon: speaking ? <VolumeX size={14} strokeWidth={1.65} aria-hidden="true" /> : <Volume2 size={14} strokeWidth={1.65} aria-hidden="true" />,
      onSelect: () => {
        if (speaking) stopSpeaking?.()
        else speak(message.id, text)
      },
    }] : []),
    ...(onFork ? [{
      id: 'fork',
      label: t('chat.message.forkThread'),
      icon: <GitBranch size={14} strokeWidth={1.65} aria-hidden="true" />,
      onSelect: () => onFork(message.id),
    }] : []),
  ] : []

  const copyLabel = copyStatus === 'copied' ? t('chat.message.copied') : t('chat.message.copy')

  const bubble = (
    <article className="thread-message" data-variant={variant} data-kind={kind}
      data-command={isCompactCommand ? 'compact' : undefined} data-copy-status={copyStatus ?? undefined}>
      <div className="thread-bubble" dir="auto" tabIndex={hasActions ? 0 : undefined}
        onMouseDown={(event) => {
          if (event.button === 0 && hasActions && !(event.target instanceof Element && event.target.closest('a, button, input, textarea, select, summary, label, [role="checkbox"], .choice-card, .widget-frame'))) {
            event.currentTarget.focus({ preventScroll: true })
          }
        }}
        onContextMenu={(event) => {
          if (!hasActions) return
          if (event.target instanceof Element && event.target.closest('a, input, textarea, select')) return
          if (hasLocalSelection(event.currentTarget)) return
          event.preventDefault()
          setContextMenu({ anchor: { x: event.clientX, y: event.clientY } })
        }}>
        {message.replyTo && <div className="thread-quote" aria-label={t('chat.quoteAria')}>
          <Reply aria-hidden="true" size={13} strokeWidth={1.75} className="shrink-0 opacity-75" />
          <span className="min-w-0 truncate">{translateReplyPreviewText(message.replyTo, locale, replyTargetMessage) || t('chat.originalMessage')}</span>
        </div>}
        {message.quotedItem && <div className="thread-quote thread-item-quote" data-item-kind={message.quotedItem.kind} aria-label={t('tasks.items.quotedAria')}>
          <CornerDownRight aria-hidden="true" size={12} strokeWidth={1.8} className="shrink-0 opacity-75" />
          <span className="thread-item-quote-badge" data-item-kind={message.quotedItem.kind}>{t(itemKindLabelKeys[message.quotedItem.kind])}</span>
          <span className="shrink-0 opacity-75 tabular-nums">#{message.quotedItem.seq}</span>
          <span className="min-w-0 truncate">{message.quotedItem.title}</span>
        </div>}
        {threadCheckin && (
          <button
            type="button"
            className="thread-checkin-source"
            aria-label={t('tasks.thread.viewAria', { title: threadCheckin.threadTitle })}
            onClick={() => conversationActions.openThread(threadCheckin.threadSessionId)}
          >
            <CornerDownRight size={12} aria-hidden="true" className="shrink-0 opacity-75" />
            <span className="min-w-0 truncate">{threadCheckin.threadTitle}</span>
            <ArrowUpRight size={13} aria-hidden="true" className="shrink-0 opacity-75" />
          </button>
        )}
        {isAutoReply && message.autoReply ? (
          <section className="thread-auto-reply" aria-label={t('chat.message.autoReplyAria')}>
            <div className="thread-auto-reply-header">
              <span className="thread-auto-reply-badge">{t('chat.message.autoReplyBadge')}</span>
              <span className="thread-auto-reply-reason">{message.autoReply.reason}</span>
            </div>
            <p className="whitespace-pre-wrap">{text}</p>
          </section>
        ) : kind === 'scheduled_reminder' ? (
          <section aria-label={t('chat.message.reminder')}>
            <div className="flex items-center gap-2 text-sm font-medium"><PixelArt name="reminder" />{t('chat.message.reminder')}</div>
            <p className="mt-1 whitespace-pre-wrap">{text}</p>
          </section>
        ) : role === 'assistant' && !kind && message.ambientAlert ? (
          <AmbientAlertCard messageId={message.id} alert={message.ambientAlert} />
        ) : isCompactCommand ? (
          <p className="thread-compact-command whitespace-pre-wrap">{text}</p>
        ) : notice ? (
          <p className="whitespace-pre-wrap">{displayText}</p>
        ) : user ? (
          text && <p className="whitespace-pre-wrap">{text}</p>
        ) : (
          <AssistantMarkdown text={displayText} attachments={attachments} download={download.download} version={version} />
        )}
        {bottomAttachments.length > 0 && (
          <div className="thread-files">
            {bottomAttachments.map((attachment) => (
              <AttachmentTile key={attachment.id} attachment={attachment} version={version} onDownload={download.download} />
            ))}
          </div>
        )}
        {message.cards && message.cards.length > 0 && (
          <div className="choice-card-list">
            {message.cards.map((card) => (
              <ChoiceCard
                key={card.id}
                messageId={message.id}
                card={card}
                state={message.cardStates?.find((item) => item.cardId === card.id)}
                hideSourceThreadId={threadCheckin?.threadSessionId}
                onReply={canReply ? triggerReply : undefined}
              />
            ))}
          </div>
        )}
        {download.error && <p role="alert" className="thread-download-error">{download.error}</p>}
        {download.savedMessage && <p role="status" className="thread-download-status">{download.savedMessage}</p>}
      </div>
      {hasActions && (
        <div className="message-actions" onMouseDown={(event) => event.preventDefault()}>
          {canReply && <Button type="button" variant="ghost" size="icon" title={t('chat.message.reply')} aria-label={t('chat.message.reply')}
            onClick={triggerReply}>
            <Reply strokeWidth={1.65} aria-hidden="true" />
          </Button>}
          {text && (
            <Button type="button" variant="ghost" size="icon" data-copied={copyStatus === 'copied' ? 'true' : undefined}
              title={copyLabel} aria-label={copyLabel} onClick={() => void triggerCopy(text)}>
              {copyStatus === 'copied'
                ? <Check strokeWidth={1.85} aria-hidden="true" />
                : <Copy strokeWidth={1.65} aria-hidden="true" />}
            </Button>
          )}
          {text && role === 'assistant' && speak && (
            <Button type="button" variant="ghost" size="icon" title={speaking ? t('chat.message.stopSpeaking') : t('chat.message.speak')}
              aria-label={speaking ? t('chat.message.stopSpeaking') : t('chat.message.speak')} onClick={speaking ? stopSpeaking : () => speak(message.id, text)}>
              {speaking ? <VolumeX strokeWidth={1.65} aria-hidden="true" /> : <Volume2 strokeWidth={1.65} aria-hidden="true" />}
            </Button>
          )}
          {onFork && <Button type="button" variant="ghost" size="icon" title={t('chat.message.forkThread')} aria-label={t('chat.message.forkThread')}
            onClick={() => onFork(message.id)}><GitBranch strokeWidth={1.65} aria-hidden="true" /></Button>}
          <span role="status" className="message-action-status">
            {copyStatus ? t(copyStatus === 'copied' ? 'chat.message.copied' : 'chat.message.copyFailed') : ''}
          </span>
        </div>
      )}
      {contextMenu && contextItems.length > 0 && (
        <ContextMenu anchor={contextMenu.anchor} ariaLabel={t('chat.message.reply')} items={contextItems} onClose={closeContextMenu} />
      )}
    </article>
  )
  if (!steps?.length) return bubble
  return (
    <div className="task-message-flow">
      <TurnSteps steps={steps} attachments={attachments} download={download.download} version={version} onStepContextMenu={handleStepContextMenu} />
      {bubble}
    </div>
  )
})
