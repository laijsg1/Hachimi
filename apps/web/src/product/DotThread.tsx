import { Bell, BookOpen, ListChecks, Search } from 'lucide-react'
import type { Message as ChatMessage } from '@hachimi/protocol'
import { useState } from 'react'
import type { ReactNode } from 'react'
import { ChatContainerContent, ChatContainerRoot } from '../framework/vendor/prompt-kit/chat-container.tsx'
import { Message, MessageContent } from '../framework/vendor/prompt-kit/message.tsx'
import { PromptSuggestion } from '../framework/vendor/prompt-kit/prompt-suggestion.tsx'
import { ScrollButton } from '../framework/vendor/prompt-kit/scroll-button.tsx'
import { SystemMessage } from '../framework/vendor/prompt-kit/system-message.tsx'

const suggestions = [
  { icon: Search, label: '整理网页资料', draft: '帮我查阅并整理关于这个主题的公开资料：' },
  { icon: ListChecks, label: '比较几个选项', draft: '帮我比较以下选项，列出各自的优缺点：' },
  { icon: BookOpen, label: '起草一份报告', draft: '帮我起草一份简明报告，主题是：' },
]

export function DotWelcome({ onSuggestion }: { onSuggestion: (draft: string) => void }) {
  return (
    <section className="dot-welcome flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-4 py-5 text-center">
      <span className="dot-mark size-12" aria-hidden="true"><span /></span>
      <h1 className="mt-6 text-2xl font-medium tracking-tight sm:text-4xl">你好，我是 Dot</h1>
      <p className="mt-3 text-sm text-muted-foreground sm:text-base">今天想一起做点什么？</p>
      <div className="mt-7 flex max-w-full flex-wrap justify-center gap-2">
        {suggestions.map(({ icon: Icon, label, draft }) => (
          <PromptSuggestion
            key={label} type="button" className="h-11 gap-2 bg-transparent px-3.5 text-muted-foreground"
            onClick={() => onSuggestion(draft)}
          >
            <Icon className="size-4" aria-hidden="true" />{label}
          </PromptSuggestion>
        ))}
      </div>
    </section>
  )
}

export function DotThread({ messages, children, onReport }: {
  messages: readonly ChatMessage[]
  children: ReactNode
  onReport: (name: string) => Promise<void>
}) {
  return (
    <div className="relative flex min-h-0 flex-1">
      <ChatContainerRoot className="dot-scroll min-h-0 w-full">
        <ChatContainerContent className="w-full">
          <div className="dot-column mx-auto w-full max-w-3xl px-4 pt-7 pb-8 md:px-7 md:pt-12">
            <ol aria-label="消息" className="flex min-w-0 flex-col gap-6">
              {messages.map((message) => <li key={message.id}><ThreadMessage message={message} onReport={onReport} /></li>)}
            </ol>
            <div className={messages.length ? 'mt-6' : undefined}>{children}</div>
          </div>
        </ChatContainerContent>
        <div className="pointer-events-none absolute inset-x-0 bottom-2 mx-auto flex max-w-3xl justify-end px-4 md:px-7">
          <ScrollButton type="button" aria-label="滚动到最新消息" className="size-11" />
        </div>
      </ChatContainerRoot>
    </div>
  )
}

function ThreadMessage({ message, onReport }: { message: ChatMessage; onReport: (name: string) => Promise<void> }) {
  const [reportError, setReportError] = useState(false)
  if (message.kind === 'scheduled_reminder') {
    return (
      <section aria-label="定时提醒" className="rounded-2xl border border-border bg-accent/40 px-4 py-3">
        <div className="flex items-center gap-2 text-sm font-medium">
          <Bell className="size-4 text-muted-foreground" aria-hidden="true" /> 定时提醒
        </div>
        <p className="mt-1 text-sm break-words whitespace-pre-wrap">{message.text}</p>
      </section>
    )
  }
  if (message.role === 'user') {
    return (
      <Message className="justify-end">
        <MessageContent className="max-w-[86%] rounded-[1.4rem] bg-(--dot-user) px-4 py-2.5 whitespace-pre-wrap">
          {message.text}
        </MessageContent>
      </Message>
    )
  }
  if (message.role === 'system') return <SystemMessage className="dot-notice">{message.text}</SystemMessage>
  return (
    <Message className="block min-w-0">
      <MessageContent markdown className="dot-markdown min-w-0 rounded-none bg-transparent p-0"
        components={message.attachments.length ? {
          a: ({ href, children }) => {
            const attachment = message.attachments.find(({ name }) => href === 'reports/' + encodeURIComponent(name)
              || href === 'reports/' + name)
            if (!attachment) return <a href={href}>{children}</a>
            return (
              <button type="button" className="underline underline-offset-4"
                onClick={() => { setReportError(false); void onReport(attachment.name).catch(() => setReportError(true)) }}>
                {children}
              </button>
            )
          },
        } : undefined}>
        {message.text}
      </MessageContent>
      {reportError && <p role="alert" className="text-sm text-destructive">无法下载报告</p>}
    </Message>
  )
}
