import { ArrowUp, BookOpen, ListChecks, Search } from 'lucide-react'
import type { MessageV2 } from '@hachimi/protocol'
import type { ReactNode } from 'react'
import { useThreadScroll } from '../framework/components/use-thread-scroll.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { ThreadMessage } from './ThreadMessage.tsx'

const suggestions = [
  { icon: Search, label: '整理网页资料', draft: '帮我查阅并整理关于这个主题的公开资料：' },
  { icon: ListChecks, label: '比较几个选项', draft: '帮我比较以下选项，列出各自的优缺点：' },
  { icon: BookOpen, label: '起草一份报告', draft: '帮我起草一份简明报告，主题是：' },
]

export function DotWelcome({ onSuggestion }: { onSuggestion: (draft: string) => void }) {
  return (
    <section className="dot-welcome flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-4 py-5 text-center">
      <span className="dot-mark size-12" aria-hidden="true"><span /></span>
      <h1 className="mt-5 text-2xl font-medium tracking-tight sm:text-4xl">今天想做什么？</h1>
      <div className="mt-6 flex max-w-full flex-wrap justify-center gap-2">
        {suggestions.map(({ icon: Icon, label, draft }) => (
          <Button key={label} type="button" variant="outline" className="h-11 rounded-full px-3.5 text-muted-foreground"
            onClick={() => onSuggestion(draft)}>
            <Icon aria-hidden="true" />{label}
          </Button>
        ))}
      </div>
      <ol aria-label="消息" />
    </section>
  )
}

export function DotThread({ messages, version, children, oldest, pending, route, viewingHistory, paging, connected, speak, stopSpeaking }: {
  messages: readonly MessageV2[]
  version: number
  children: ReactNode
  oldest: number
  pending: number
  route: number
  viewingHistory: boolean
  paging: boolean
  connected: boolean
  speak?: (text: string) => void
  stopSpeaking?: () => void
}) {
  const scroll = useThreadScroll(oldest, messages.at(-1)?.seq ?? 0, pending, route, viewingHistory)
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {viewingHistory && (
        <div className="history-boundary">
          <span>正在查看较早消息</span>
          <Button type="button" variant="outline" size="sm" disabled={!connected || paging}
            onClick={() => void conversationActions.browse(true)}>返回最新</Button>
        </div>
      )}
      <div className="dot-scroll min-h-0 flex-1 overflow-y-auto" ref={scroll.host} onScroll={scroll.onScroll}>
        <div className="dot-column mx-auto w-full max-w-3xl px-4 py-6 md:px-7">
          {oldest > 1 && (
            <div className="mb-5 text-center">
              <Button type="button" variant="ghost" disabled={!connected || paging} onClick={() => {
                scroll.recordHistoryAnchor()
                void conversationActions.browse()
              }}><ArrowUp aria-hidden="true" />{paging ? '正在加载…' : '加载更早消息'}</Button>
            </div>
          )}
          <ol aria-label="消息" className="flex min-w-0 flex-col gap-5">
            {messages.map((message) => (
              <li key={message.id} data-message-seq={message.seq}>
                <ThreadMessage message={message} version={version} speak={speak} stopSpeaking={stopSpeaking} />
              </li>
            ))}
          </ol>
          {children}
        </div>
      </div>
    </div>
  )
}
