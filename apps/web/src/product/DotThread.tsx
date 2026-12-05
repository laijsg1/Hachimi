import { canReplyToMessage, replyPreview } from '@hachimi/protocol'
import { ArrowDown, ArrowUp, ChevronUp, Reply } from 'lucide-react'
import type { ActiveTurnStream, MessageV2, ReplyToSummary, TurnV2 } from '@hachimi/protocol'
import type { ReactNode, RefObject } from 'react'
import { useDelayedBoolean } from '../framework/components/use-delayed-boolean.ts'
import { useThreadScroll } from '../framework/components/use-thread-scroll.ts'
import type { ThreadScrollPosition, ThreadScrollTarget } from '../framework/components/use-thread-scroll.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { AssistantMarkdown } from './AssistantMarkdown.tsx'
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
  if (!authRevoked && !unpaired && !localError && !agyLoginNeeded && !agyUnavailable && !install) return null
  return (
    <div className="welcome-auth-card settings-group">
      {authRevoked ? <>
        <p className="text-muted-foreground">设备授权已失效，请重新配对</p>
        <Button type="button" className="rounded-full" onClick={onPair}>重新配对</Button>
      </> : localError ? <>
        <p role="alert" className="text-destructive">{localError.message}</p>
        <div className="flex flex-wrap justify-center gap-2">
          <Button type="button" className="rounded-full" onClick={localError.retry}>重试启动</Button>
          <Button type="button" variant="secondary" className="rounded-full" onClick={localError.openSettings}>打开设置</Button>
        </div>
      </> : unpaired ? <Button type="button" className="rounded-full" onClick={onPair}>立即配对</Button>
        : install ? <>
          <Button type="button" className="rounded-full" disabled={install.pending} onClick={install.start}>自动安装 agy</Button>
          {install.pending && <p role="status" className="text-muted-foreground">{install.progress}</p>}
          {install.error && <p role="alert" className="text-destructive">{install.error}</p>}
        </> : agyLoginNeeded ? <>
        <p className="text-muted-foreground">登录 Antigravity 后即可运行对话任务。</p>
        <Button type="button" className="rounded-full" onClick={onLogin}>使用 Google 登录 Antigravity</Button>
      </> : <p className="text-muted-foreground">当前设备未检测到 agy CLI，请在设置中查看状态。</p>}
    </div>
  )
}

export function DotWelcome(props: WelcomeNoticeProps) {
  return (
    <section className="dot-welcome flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-4 pt-8 pb-12 text-center">
      <WelcomeHero />
      <h1 className="mt-4 text-2xl font-medium tracking-tight sm:text-4xl">今天想做什么？</h1>
      <WelcomeAuthCard {...props} />
      <ol aria-label="消息" />
    </section>
  )
}

const dayFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' })
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

function messageTime(instant: Date, today: string) {
  const date = dayFormat.format(instant)
  return (date === today ? '今天' : date) + ' ' + timeFormat.format(instant)
}

export function DotThread({
  messages, activeTasks, activeTurnStreams = [], replyPreviews, version, children, oldest, pending, route, viewingHistory, paging, connected,
  speakingId, speak, stopSpeaking, onReply, welcomeReturn, onNearBottomChange, sessionId, position, pushTarget, onFork,
  onRevealHistory, covered = false, sendRevision = 0, ...notices
}: WelcomeNoticeProps & {
  sessionId?: string
  position?: RefObject<ThreadScrollPosition>
  pushTarget?: ThreadScrollTarget
  onFork?: (id: string) => void
  messages: readonly MessageV2[]
  activeTasks: readonly TurnV2[]
  activeTurnStreams?: readonly ActiveTurnStream[]
  replyPreviews: Readonly<Record<string, { text: string; userMessageId: string; title: string }>>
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
  const today = dayFormat.format(Date.now())
  const responded = new Set(messages.flatMap(({ turnId, role, kind }) =>
    turnId && ((role === 'assistant' && !(sessionId && kind === 'receipt')) || kind === 'system_notice') ? [turnId] : []))
  const streams = sessionId ? activeTurnStreams.filter(stream => !responded.has(stream.turnId)) : []
  const streaming = new Set(streams.map(stream => stream.turnId))
  const waiting = activeTasks.filter(({ id, source, executionStatus }) =>
    (source === 'router' || (sessionId && source === 'worker')) && (executionStatus === 'queued' || executionStatus === 'running')
    && !streaming.has(id) && !responded.has(id) && !replyPreviews[id]?.text)
  const latestUser = messages.findLast(({ role }) => role === 'user')
  function interleavedQuote(turnId: string, { userMessageId, title }: Pick<TurnV2, 'userMessageId' | 'title'>) {
    if (latestUser?.id === userMessageId) return ''
    const origin = messages.find((message) => message.role === 'user' && message.id === userMessageId)
    return (origin && (replyPreview(origin.text) || replyPreview(origin.attachments.map(({ name }) => name).join('、'))))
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
  return (
    <div className="dot-thread flex min-h-0 flex-1 flex-col">
      {viewingHistory && (
        <div className="history-boundary">
          <span>正在查看较早消息</span>
          <Button type="button" variant="outline" size="sm" disabled={!connected || paging}
            onClick={() => void conversationActions.browse(true, sessionId)}>返回最新</Button>
        </div>
      )}
      <div className="dot-scroll min-h-0 flex-1 overflow-y-auto" ref={scroll.host} onScroll={scroll.onScroll}>
        <div className="dot-column thread-column" ref={scroll.content}>
          {oldest > 1 && (
            <div className="mb-5 text-center">
              <Button type="button" variant="ghost" disabled={!connected || paging} onClick={() => {
                scroll.recordHistoryAnchor()
                void conversationActions.browse(false, sessionId)
              }}><ArrowUp aria-hidden="true" />{paging ? '正在加载…' : '加载更早消息'}</Button>
            </div>
          )}
          <ol aria-label="消息" className="thread-list">
            {messages.map((message, index) => {
              const previous = messages[index - 1]
              const gap = !previous || message.createdAtMs - previous.createdAtMs > 10 * 60_000
              const instant = gap ? new Date(message.createdAtMs) : undefined
              const divider = instant && Number.isFinite(instant.getTime()) ? instant : undefined
              const grouped = !divider && previous?.role === message.role && previous.kind === message.kind
                && message.kind !== 'receipt'
              return (
                <li key={message.id} data-message-id={message.id} tabIndex={-1}
                  data-sealed-turn={sessionId && message.steps?.length ? message.turnId : undefined}
                  data-request-id={sessionId && message.steps?.length ? message.replyTo?.id : undefined}
                  data-reply-turn={message.role === 'assistant' ? message.turnId ?? undefined : undefined} data-message-seq={message.seq} data-grouped={grouped || undefined}>
                  {divider && <time className="thread-time" dateTime={divider.toISOString()}>
                    {messageTime(divider, today)}
                  </time>}
                  <ThreadMessage showSteps={Boolean(sessionId)} message={message} version={version} speaking={speakingId === message.id} speak={speak} stopSpeaking={stopSpeaking} onReply={onReply} onFork={canReplyToMessage(message) ? onFork : undefined} />
                </li>
              )
            })}
          </ol>
          {!viewingHistory && Object.entries(replyPreviews).map(([turnId, preview]) => {
            const { text } = preview
            if (!text) return null
            const quoteLabel = interleavedQuote(turnId, preview)
            const quoteId = quoteLabel ? 'preview-origin-' + turnId : undefined
            return (
              <div key={turnId} className="thread-message mt-3">
                <div className="thread-bubble" dir="auto">
                  {quoteLabel && <div className="thread-quote" role="note" aria-label="引用的消息">
                    <Reply aria-hidden="true" size={13} strokeWidth={1.75} className="shrink-0 opacity-75" />
                    <span id={quoteId} className="min-w-0 truncate">{quoteLabel}</span>
                  </div>}
                  <div role="status" aria-label="助手正在回复" aria-describedby={quoteId}>
                    <AssistantMarkdown text={text} />
                  </div>
                </div>
              </div>
            )
          })}
          {!viewingHistory && streams.map(stream => {
            const task = activeTasks.find(task => task.id === stream.turnId)
            const label = stream.userMessageId && interleavedQuote(stream.turnId, { userMessageId: stream.userMessageId, title: task?.title ?? '' })
            return <section key={stream.userMessageId ?? stream.turnId} data-live-turn={stream.turnId} data-request-id={stream.userMessageId}
              className="task-live-stream" role="status" aria-live="off" aria-label="助手正在回复">
              {label && <div className="thread-quote">{label}</div>}
              <TurnSteps steps={stream.steps} />
              {stream.truncatedCount > 0 && <small>部分步骤已截断（{stream.truncatedCount}）</small>}
              {stream.activeText && <AssistantMarkdown text={stream.activeText} />}
              <span className="task-live-dot" aria-hidden="true" />
            </section>
          })}
          {!viewingHistory && (sessionId
            ? waiting.map((task) => {
              const quoteLabel = interleavedQuote(task.id, task)
              return (
                <p key={task.id} role="status" aria-label="助手正在回复" className="mt-3 flex items-center gap-2 text-sm text-muted-foreground">
                  <span className="task-live-dot" aria-hidden="true" />
                  {quoteLabel && <span className="min-w-0 truncate text-xs">{quoteLabel}</span>}
                </p>
              )
            })
            : showTypingBubble && waiting.map(({ id, generation }) => (
              <div key={id + ':' + generation} className="thread-message mt-3">
                <div role="status" aria-label="Hachimi 正在回复" className="thread-bubble typing-bubble">
                  <span className="typing-dots" aria-hidden="true">
                    <span className="typing-dot" />
                    <span className="typing-dot" />
                    <span className="typing-dot" />
                  </span>
                </div>
              </div>
            ))
          )}
          {children}
        </div>
        {welcomeReturn && (
          <section className="dot-welcome thread-welcome-stage" ref={scroll.stage} aria-label="欢迎回来">
            <button type="button" className="welcome-history-cue" data-visible={scroll.atBottom || undefined}
              tabIndex={scroll.atBottom ? 0 : -1} aria-hidden={!scroll.atBottom || undefined} onClick={onRevealHistory}>
              <ChevronUp aria-hidden="true" />
              <span>历史对话</span>
            </button>
            <div className="welcome-stage-body">
              <WelcomeHero />
              <h1 className="mt-4 text-2xl font-medium tracking-tight sm:text-4xl">今天想做什么？</h1>
              <WelcomeAuthCard {...notices} />
            </div>
          </section>
        )}
      </div>
      {!viewingHistory && !scroll.atBottom && (
        <Button type="button" variant="outline" size="icon" className="thread-scroll-bottom"
          aria-label="滚动到底部" onClick={scroll.scrollToBottom}>
          <ArrowDown aria-hidden="true" />
        </Button>
      )}
    </div>
  )
}
