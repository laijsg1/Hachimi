import { canReplyToMessage, replyPreview } from '@hachimi/protocol'
import { ArrowDown, ArrowUp, ChevronUp, Copy, Reply } from 'lucide-react'
import type { ActiveTurnStream, DotState, MessageV2, ReplyToSummary, TurnV2 } from '@hachimi/protocol'
import { useCallback, useMemo, useState } from 'react'
import type { MouseEvent, ReactNode, RefObject } from 'react'
import { copyText } from '../framework/components/clipboard.ts'
import { ContextMenu } from '../framework/components/ContextMenu.tsx'
import { useDelayedBoolean } from '../framework/components/use-delayed-boolean.ts'
import { useThreadScroll } from '../framework/components/use-thread-scroll.ts'
import type { ThreadScrollPosition, ThreadScrollTarget } from '../framework/components/use-thread-scroll.ts'
import { isHeartbeatNotice, useI18n } from '../framework/i18n/index.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { AssistantMarkdown } from './AssistantMarkdown.tsx'
import { PixelArt } from './pixel-art/PixelArt.tsx'
import { formatThreadStatusLabel } from './TaskThreadAnchorCard.tsx'
import { TurnSteps } from './TurnSteps.tsx'
import { ThreadMessage } from './ThreadMessage.tsx'

export type WelcomeNoticeProps = {
  authRevoked: boolean
  unpaired: boolean
  localError?: { message: string; retry: () => void; openSettings: () => void }
  install?: { pending: boolean; progress: string; error: string | null; start: () => void }
  agyLoginNeeded: boolean
  agyUnavailable: boolean
  onLogin: () => void
  onPair: () => void
}

function WelcomeHero() {
  return (
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcSet="/pixels/welcome-hero-static.webp" />
      <img src="/pixels/welcome-hero.webp" alt="" aria-hidden="true" width={125} height={125} decoding="async" className="welcome-hero" />
    </picture>
  )
}

function WelcomeAuthCard({ authRevoked, unpaired, localError, agyLoginNeeded, agyUnavailable, install, onLogin, onPair }: WelcomeNoticeProps) {
  const { t } = useI18n()
  if (!authRevoked && !unpaired && !localError && !agyLoginNeeded && !agyUnavailable && !install) return null
  return (
    <div className="welcome-auth-card settings-group">
      {authRevoked ? <>
        <p className="text-muted-foreground">{t('errors.authRevoked')}</p>
        <Button type="button" className="rounded-full" onClick={onPair}>{t('chat.header.rePair')}</Button>
      </> : localError ? <>
        <p role="alert" className="text-destructive">{localError.message}</p>
        <div className="flex flex-wrap justify-center gap-2">
          <Button type="button" className="rounded-full" onClick={localError.retry}>{t('chat.welcome.retryStart')}</Button>
          <Button type="button" variant="secondary" className="rounded-full" onClick={localError.openSettings}>{t('chat.welcome.openSettings')}</Button>
        </div>
      </> : unpaired ? <>
        <p className="max-w-md text-muted-foreground">{t('chat.welcome.unpairedDescription')}</p>
        <div className="flex flex-wrap justify-center gap-2">
          <Button type="button" className="rounded-full" onClick={onPair}>{t('chat.welcome.pairNow')}</Button>
          <Button type="button" variant="secondary" className="rounded-full"
            onClick={() => void conversationActions.openExternalUrl('https://hachimi-agent.com')}>
            {t('chat.welcome.setupGuide')}
          </Button>
        </div>
      </> : install ? <>
          <Button type="button" className="rounded-full" disabled={install.pending} onClick={install.start}>{t('settings.localGateway.autoInstallAgy')}</Button>
          {install.pending && <p role="status" className="text-muted-foreground">{install.progress}</p>}
          {install.error && <p role="alert" className="text-destructive">{install.error}</p>}
        </> : agyLoginNeeded ? <>
        <p className="text-muted-foreground">{t('chat.welcome.agyNeeded')}</p>
        <Button type="button" className="rounded-full" onClick={onLogin}>{t('settings.account.loginWithGoogle')}</Button>
      </> : <p className="text-muted-foreground">{t('chat.welcome.agyUnavailable')}</p>}
    </div>
  )
}

export function DotWelcome(props: WelcomeNoticeProps) {
  const { t } = useI18n()
  return (
    <section className="dot-welcome flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-4 pt-8 pb-12 text-center">
      <WelcomeHero />
      <h1 className="mt-4 text-2xl font-medium tracking-tight sm:text-4xl">{t('chat.welcome.prompt')}</h1>
      <WelcomeAuthCard {...props} />
      <ol aria-label={t('chat.messagesAria')} />
    </section>
  )
}

function isPromptOrigin(message: MessageV2) {
  return message.role === 'user' || (message.role === 'system' && !message.kind && Boolean(message.turnId))
}

function TaskLiveActivity({ task, dot, threadStatusLabel, writing }: {
  task?: TurnV2
  dot?: DotState
  threadStatusLabel?: string | null
  writing?: boolean
}) {
  const { t, locale } = useI18n()
  const awaiting = Boolean(task?.hasPendingApproval || dot?.status === 'awaiting_permission')
  const stopping = task?.executionStatus === 'cancelling'
  const queued = !awaiting && !stopping && task?.executionStatus === 'queued'
  const rawLabel = [threadStatusLabel ?? undefined, dot?.status === 'working' ? dot.label : undefined]
    .find((label) => label && !isHeartbeatNotice(label))
  const liveLabel = formatThreadStatusLabel(rawLabel, awaiting ? 'awaiting_permission' : undefined, t, locale)
  const state = awaiting ? 'awaiting_permission' : stopping ? 'stopping' : queued ? 'queued' : 'working'
  const sprite = awaiting ? 'thought' : (stopping || queued) ? 'loading' : 'working'
  const text = awaiting
    ? t('chat.working.awaitingPermission')
    : stopping
      ? t('chat.working.stopping')
      : queued
        ? t('chat.working.queued')
        : writing
          ? t('chat.working.writing')
          : liveLabel || t('chat.working.thinking')
  return (
    <div className="task-live-activity" data-state={state}>
      <span className="task-live-cat" aria-hidden="true">
        <PixelArt name={sprite} />
      </span>
      <span className="task-live-status-text">{text}</span>
    </div>
  )
}

export function DotThread({
  messages, messageIndex, activeTasks, activeTurnStreams = [], dots, threadStatusLabel, replyPreviews, version, children, oldest, pending, route, viewingHistory, paging, connected,
  speakingId, speak, stopSpeaking, onReply, welcomeReturn, onNearBottomChange, sessionId, position, pushTarget, onFork,
  onRevealHistory, covered = false, sendRevision = 0, ...notices
}: WelcomeNoticeProps & {
  sessionId?: string
  position?: RefObject<ThreadScrollPosition>
  pushTarget?: ThreadScrollTarget
  onFork?: (id: string) => void
  messages: readonly MessageV2[]
  messageIndex?: ReadonlyMap<string, MessageV2>
  activeTasks: readonly TurnV2[]
  activeTurnStreams?: readonly ActiveTurnStream[]
  dots?: Readonly<Record<string, DotState>>
  threadStatusLabel?: string | null
  replyPreviews: Readonly<Record<string, { text: string; userMessageId: string; title: string; afterSeq?: number }>>
  version: number
  children: ReactNode
  oldest: number
  pending: number
  route: number
  viewingHistory: boolean
  paging: boolean
  connected: boolean
  speakingId: string | null
  speak?: (id: string, text: string) => void
  stopSpeaking?: () => void
  onReply: (reply: ReplyToSummary) => void
  welcomeReturn: boolean
  onNearBottomChange: (atBottom: boolean) => void
  onRevealHistory: () => void
  covered?: boolean
  sendRevision?: number
}) {
  const { t, formatDate, formatTime } = useI18n()
  const resolvedMessageIndex = useMemo(
    () => messageIndex ?? new Map(messages.map((message) => [message.id, message])),
    [messageIndex, messages],
  )
  const [liveContextMenu, setLiveContextMenu] = useState<{ anchor: { x: number; y: number }; text: string } | null>(null)
  const closeLiveContextMenu = useCallback(() => setLiveContextMenu(null), [])
  const openLiveContextMenu = useCallback((event: MouseEvent<HTMLElement>, content: string) => {
    if (!content.trim()) return
    if (event.target instanceof Element && event.target.closest('a, input, textarea, select')) return
    const selection = window.getSelection()
    if (selection && selection.toString().trim() && selection.rangeCount > 0) {
      const anchorNode = selection.anchorNode
      const focusNode = selection.focusNode
      if ((anchorNode && event.currentTarget.contains(anchorNode)) || (focusNode && event.currentTarget.contains(focusNode))) return
    }
    event.preventDefault()
    setLiveContextMenu({ anchor: { x: event.clientX, y: event.clientY }, text: content })
  }, [])
  const today = formatDate(Date.now(), { preset: 'medium' })
  const todayLabel = t('common.today')
  function messageTime(instant: Date) {
    const date = formatDate(instant, { preset: 'medium' })
    return `${date === today ? todayLabel : date} ${formatTime(instant, { preset: 'hm-24h' })}`
  }
  const responded = new Set(messages.flatMap(({ turnId, role, kind }) =>
    turnId && ((role === 'assistant' && !(sessionId && kind === 'receipt')) || kind === 'system_notice') ? [turnId] : []))
  const streams = sessionId ? activeTurnStreams.filter(stream => !responded.has(stream.turnId)) : []
  const streaming = new Set(streams.map(stream => stream.turnId))
  const waiting = activeTasks.filter(({ id, source, executionStatus }) =>
    (source === 'router' || (sessionId && source === 'worker')) && (executionStatus === 'queued' || executionStatus === 'running')
    && !streaming.has(id) && !responded.has(id) && !replyPreviews[id]?.text)
  const latestOrigin = messages.findLast(isPromptOrigin)
  function interleavedQuote(turnId: string, { userMessageId, title }: Pick<TurnV2, 'userMessageId' | 'title'>) {
    if (latestOrigin?.id === userMessageId) return ''
    const origin = messages.find((message) => isPromptOrigin(message) && message.id === userMessageId)
    return (origin && (replyPreview(origin.text) || replyPreview(origin.attachments.map(({ name }) => name).join(t('common.listSeparator')))))
      || activeTasks.find(({ id }) => id === turnId)?.title || title
  }
  const primaryWaiting = !sessionId && !viewingHistory && connected && waiting.length > 0
  const showTypingBubble = useDelayedBoolean(primaryWaiting, 300)
  const previewSignature = Object.entries(replyPreviews)
    .filter(([, preview]) => Boolean(preview.text))
    .map(([turnId, preview]) => turnId + ':' + preview.text.length)
    .join(',')
  const liveSignature = streams.map(({ turnId, steps, activeSeq, activeText }) =>
    [turnId, steps.length, activeSeq, activeText.length].join(':'))
  const tailSignature = [Number(showTypingBubble), sessionId ? [waiting.length, ...liveSignature].join(',') : 0, previewSignature].join('|')
  const scroll = useThreadScroll(
    oldest, messages.at(-1)?.seq ?? 0, pending, route, viewingHistory, welcomeReturn, onNearBottomChange, position, pushTarget, covered, sendRevision, tailSignature, Boolean(sessionId),
  )
  const anchoredPreviews = new Map<number, Array<[string, { text: string; userMessageId: string; title: string; afterSeq?: number }]>>()
  const unanchoredPreviews: Array<[string, { text: string; userMessageId: string; title: string; afterSeq?: number }]> = []
  if (!viewingHistory) {
    for (const entry of Object.entries(replyPreviews)) {
      const [, preview] = entry
      if (!preview.text) continue
      const afterSeq = preview.afterSeq
      let anchorIdx = -1
      if (afterSeq !== undefined) {
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messages[i]!.seq <= afterSeq) {
            anchorIdx = i
            break
          }
        }
      }
      if (anchorIdx >= 0) {
        const list = anchoredPreviews.get(anchorIdx)
        if (list) list.push(entry)
        else anchoredPreviews.set(anchorIdx, [entry])
      } else {
        unanchoredPreviews.push(entry)
      }
    }
  }
  function renderPreviewBubble(turnId: string, preview: { text: string; userMessageId: string; title: string }) {
    const quoteLabel = interleavedQuote(turnId, preview)
    const quoteId = quoteLabel ? 'preview-origin-' + turnId : undefined
    return (
      <div className="thread-bubble" dir="auto">
        {quoteLabel && <div className="thread-quote" role="note" aria-label={t('chat.quoteAria')}>
          <Reply aria-hidden="true" size={13} strokeWidth={1.75} className="shrink-0 opacity-75" />
          <span id={quoteId} className="min-w-0 truncate">{quoteLabel}</span>
        </div>}
        <div role="status" aria-label={t('chat.assistantReplying')} aria-describedby={quoteId}>
          <AssistantMarkdown text={preview.text} streaming />
        </div>
      </div>
    )
  }
  return (
    <div className="dot-thread flex min-h-0 flex-1 flex-col">
      {viewingHistory && (
        <div className="history-boundary">
          <span>{t('chat.history.viewingBanner')}</span>
          <Button type="button" variant="outline" size="sm" disabled={!connected || paging}
            onClick={() => void conversationActions.browse(true, sessionId)}>{t('chat.history.backToLatest')}</Button>
        </div>
      )}
      <div className="dot-scroll min-h-0 flex-1 overflow-y-auto" ref={scroll.host} onScroll={scroll.onScroll}>
        <div className="dot-column thread-column" ref={scroll.content}>
          {oldest > 1 && (
            <div className="mb-5 text-center">
              <Button type="button" variant="ghost" disabled={!connected || paging} onClick={() => {
                scroll.recordHistoryAnchor()
                void conversationActions.browse(false, sessionId)
              }}><ArrowUp aria-hidden="true" />{paging ? t('chat.history.loadingOlder') : t('chat.history.loadOlder')}</Button>
            </div>
          )}
          <ol aria-label={t('chat.messagesAria')} className="thread-list">
            {messages.flatMap((message, index) => {
              const previous = messages[index - 1]
              const gap = !previous || message.createdAtMs - previous.createdAtMs > 10 * 60_000
              const instant = gap ? new Date(message.createdAtMs) : undefined
              const divider = instant && Number.isFinite(instant.getTime()) ? instant : undefined
              const grouped = !divider && previous?.role === message.role && previous.kind === message.kind
                && message.kind !== 'receipt' && !message.threadCheckin && !previous?.threadCheckin
                && !anchoredPreviews.has(index - 1)
              const items = [
                <li key={message.id} data-message-id={message.id} tabIndex={-1}
                  data-sealed-turn={sessionId && message.turnId ? message.turnId : undefined}
                  data-request-id={sessionId && message.turnId ? message.replyTo?.id : undefined}
                  data-reply-turn={message.role === 'assistant' ? message.turnId ?? undefined : undefined} data-message-seq={message.seq} data-grouped={grouped || undefined}>
                  {divider && <time className="thread-time" dateTime={divider.toISOString()}>
                    {messageTime(divider)}
                  </time>}
                  <ThreadMessage showSteps={Boolean(sessionId)} message={message} replyTargetMessage={message.replyTo ? resolvedMessageIndex.get(message.replyTo.id) : undefined} version={version} speaking={speakingId === message.id} speak={speak} stopSpeaking={stopSpeaking} onReply={onReply} onFork={canReplyToMessage(message) && !message.threadCheckin ? onFork : undefined} />
                </li>,
              ]
              const previews = anchoredPreviews.get(index)
              if (previews) {
                for (const [turnId, preview] of previews) {
                  items.push(
                    <li key={'preview:' + turnId} data-live-preview={turnId} className="thread-preview-item">
                      <div className="thread-message">{renderPreviewBubble(turnId, preview)}</div>
                    </li>,
                  )
                }
              }
              return items
            })}
          </ol>
          {unanchoredPreviews.map(([turnId, preview]) => (
            <div key={turnId} className="thread-message mt-3">
              {renderPreviewBubble(turnId, preview)}
            </div>
          ))}
          {!viewingHistory && streams.map(stream => {
            const task = activeTasks.find(task => task.id === stream.turnId)
            const label = stream.userMessageId && interleavedQuote(stream.turnId, { userMessageId: stream.userMessageId, title: task?.title ?? '' })
            return <section key={stream.userMessageId ?? stream.turnId} data-live-turn={stream.turnId} data-request-id={stream.userMessageId}
              className="task-live-stream" role="status" aria-live="off" aria-label={t('chat.assistantReplying')}>
              {label && <div className="thread-quote">{label}</div>}
              <TurnSteps steps={stream.steps} onStepContextMenu={openLiveContextMenu} />
              {stream.truncatedCount > 0 && <small>{t('chat.stepsTruncated', { count: stream.truncatedCount })}</small>}
              {stream.activeText.trim().length > 0 && (
                <article className="thread-message" data-variant="assistant" data-live="true">
                  <div className="thread-bubble" dir="auto"
                    onContextMenu={(event) => openLiveContextMenu(event, stream.activeText)}>
                    <AssistantMarkdown text={stream.activeText} streaming />
                  </div>
                </article>
              )}
              <TaskLiveActivity task={task} dot={dots?.[stream.turnId]} threadStatusLabel={threadStatusLabel}
                writing={stream.activeText.trim().length > 0} />
            </section>
          })}
          {!viewingHistory && (sessionId
            ? waiting.map((task) => {
              const quoteLabel = interleavedQuote(task.id, task)
              return (
                <div key={task.id} role="status" aria-label={t('chat.assistantReplying')} className="task-live-stream">
                  {quoteLabel && <div className="thread-quote">{quoteLabel}</div>}
                  <TaskLiveActivity task={task} dot={dots?.[task.id]} threadStatusLabel={threadStatusLabel} />
                </div>
              )
            })
            : showTypingBubble && waiting.length > 0 && (
              <div key="primary-typing" className="thread-message mt-3">
                <div role="status" aria-label={t('chat.hachimiReplying')} className="thread-bubble typing-bubble">
                  <span className="typing-dots" aria-hidden="true">
                    <span className="typing-dot" />
                    <span className="typing-dot" />
                    <span className="typing-dot" />
                  </span>
                </div>
              </div>
            )
          )}
          {children}
        </div>
        {welcomeReturn && (
          <section className="dot-welcome thread-welcome-stage" ref={scroll.stage} aria-label={t('chat.welcomeReturnAria')}>
            <button type="button" className="welcome-history-cue" data-visible={scroll.atBottom || undefined}
              tabIndex={scroll.atBottom ? 0 : -1} aria-hidden={!scroll.atBottom || undefined} onClick={onRevealHistory}>
              <ChevronUp aria-hidden="true" />
              <span>{t('chat.historyCue')}</span>
            </button>
            <div className="welcome-stage-body">
              <WelcomeHero />
              <h1 className="mt-4 text-2xl font-medium tracking-tight sm:text-4xl">{t('chat.welcome.prompt')}</h1>
              <WelcomeAuthCard {...notices} />
            </div>
          </section>
        )}
      </div>
      {liveContextMenu && (
        <ContextMenu
          anchor={liveContextMenu.anchor}
          ariaLabel={t('chat.message.copy')}
          items={[{
            id: 'copy',
            label: t('chat.message.copy'),
            icon: <Copy size={14} strokeWidth={1.65} aria-hidden="true" />,
            onSelect: () => { void copyText(liveContextMenu.text).catch(() => undefined) },
          }]}
          onClose={closeLiveContextMenu}
        />
      )}
      {!viewingHistory && !scroll.atBottom && (
        <div className="thread-scroll-dock">
          <Button type="button" variant="outline" size="icon" className="thread-scroll-bottom"
            aria-label={t('chat.scrollToBottom')} onClick={scroll.scrollToBottom}>
            <ArrowDown aria-hidden="true" />
          </Button>
        </div>
      )}
    </div>
  )
}
