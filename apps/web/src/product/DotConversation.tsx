import { useState } from 'react'
import { DotComposerInput } from '../framework/components/DotComposerInput.tsx'

type DraftMessage = { id: number; text: string }

export function DotConversation() {
  const [messages, setMessages] = useState<DraftMessage[]>([])

  function send(text: string) {
    setMessages((current) => [...current, { id: current.length + 1, text }])
  }

  return (
    <main className="dot-shell mx-auto flex min-h-dvh w-full max-w-2xl flex-col">
      <header className="flex items-center gap-3 py-3">
        <span aria-hidden="true" className="size-3 rounded-full bg-(--accent)" />
        <h1 className="text-xl font-semibold">Dot</h1>
      </header>
      <ol aria-label="消息" aria-live="polite" className="flex flex-1 flex-col items-end gap-3 py-6">
        {messages.map(({ id, text }) => (
          <li key={id} className="max-w-full rounded-2xl bg-(--surface) px-4 py-3 break-words whitespace-pre-wrap">
            {text}
          </li>
        ))}
      </ol>
      <DotComposerInput onSend={send} />
    </main>
  )
}
