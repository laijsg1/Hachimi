import { ArrowDown, ArrowUp, BookOpen, ListChecks, Search } from 'lucide-react'
import type { MessageV2, ReplyToSummary, TurnV2 } from '@hachimi/protocol'
import type { ReactNode } from 'react'
import { useThreadScroll } from '../framework/components/use-thread-scroll.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { PixelArt } from './pixel-art/PixelArt.tsx'
import { ThreadMessage } from './ThreadMessage.tsx'

const suggestions = [
  { icon: Search, label: '整理网页资料', draft: '帮我查阅并整理关于这个主题的公开资料：' },
  { icon: ListChecks, label: '比较几个选项', draft: '帮我比较以下选项，列出各自的优缺点：' },
  { icon: BookOpen, label: '起草一份报告', draft: '帮我起草一份简明报告，主题是：' },
]

export function DotWelcome({ onSuggestion, authRevoked, agyLoginNeeded, agyUnavailable, onLogin, onPair }: {
  onSuggestion: (draft: string) => void
  authRevoked: boolean
  agyLoginNeeded: boolean
  agyUnavailable: boolean
  onLogin: () => void
  onPair: () => void
}) {
  return (
    <section className="dot-welcome flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-4 py-5 text-center">
      <PixelArt name="window" scale={3} />
      <h1 className="mt-5 text-2xl font-medium tracking-tight sm:text-4xl">今天想做什么？</h1>
      <div className="mt-6 flex max-w-full flex-wrap justify-center gap-2">
        {suggestions.map(({ icon: Icon, label, draft }) => (
          <Button key={label} type="button" variant="outline" className="h-11 rounded-full px-3.5 text-muted-foreground"
            onClick={() => onSuggestion(draft)}>
            <Icon aria-hidden="true" />{label}
          </Button>
        ))}
      </div>
      {(authRevoked || agyLoginNeeded || agyUnavailable) && (
        <div className="welcome-auth-card settings-group">
          {authRevoked ? <>
            <p className="text-muted-foreground">设备授权已失效，请重新配对</p>
            <Button type="button" className="rounded-full" onClick={onPair}>重新配对</Button>
          </> : agyLoginNeeded ? <>
            <p className="text-muted-foreground">登录 Antigravity 后即可运行对话任务。</p>
            <Button type="button" className="rounded-full" onClick={onLogin}>使用 Google 登录 Antigravity</Button>
          </> : <p className="text-muted-foreground">当前设备未检测到 agy CLI，请在设置中查看状态。</p>}
        </div>
      )}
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

export function DotThread({ messages, activeTasks, replyPreviews, version, children, oldest, pending, route, viewingHistory, paging, connected, speakingId, speak, stopSpeaking, onReply }: {
  messages: readonly MessageV2[]
  activeTasks: readonly TurnV2[]
  replyPreviews: Readonly<Record<string, { text: string }>>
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
}) {
  const scroll = useThreadScroll(oldest, messages.at(-1)?.seq ?? 0, pending, route, viewingHistory)
  const today = dayFormat.format(Date.now())
  const responded = new Set(messages.filter(({ role, kind }) => role === 'assistant' || kind === 'system_notice').map(({ turnId }) => turnId))
  const waiting = activeTasks.filter(({ id, source, executionStatus }) =>
    source === 'router' && (executionStatus === 'queued' || executionStatus === 'running')
    && !responded.has(id) && !replyPreviews[id]?.text)
  return (
    <div className="dot-thread flex min-h-0 flex-1 flex-col">
      {viewingHistory && (
        <div className="history-boundary">
          <span>正在查看较早消息</span>
          <Button type="button" variant="outline" size="sm" disabled={!connected || paging}
            onClick={() => void conversationActions.browse(true)}>返回最新</Button>
        </div>
      )}
      <div className="dot-scroll min-h-0 flex-1 overflow-y-auto" ref={scroll.host} onScroll={scroll.onScroll}>
        <div className="dot-column thread-column" ref={scroll.content}>
          {oldest > 1 && (
            <div className="mb-5 text-center">
              <Button type="button" variant="ghost" disabled={!connected || paging} onClick={() => {
                scroll.recordHistoryAnchor()
                void conversationActions.browse()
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
                <li key={message.id} data-message-seq={message.seq} data-grouped={grouped || undefined}>
                  {divider && <time className="thread-time" dateTime={divider.toISOString()}>
                    {messageTime(divider, today)}
                  </time>}
                  <ThreadMessage message={message} version={version} speaking={speakingId === message.id} speak={speak} stopSpeaking={stopSpeaking} onReply={onReply} />
                </li>
              )
            })}
          </ol>
          {!viewingHistory && Object.entries(replyPreviews).map(([turnId, { text }]) => text && (
            <div key={turnId} className="thread-message mt-3">
              <div role="status" aria-label="助手正在回复" className="thread-bubble whitespace-pre-wrap break-all" dir="auto">{text}</div>
            </div>
          ))}
          {!viewingHistory && waiting.map(({ id }) => (
            <p key={id} role="status" className="mt-3 text-sm text-muted-foreground">已收到，正在处理…</p>
          ))}
          {children}
        </div>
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
