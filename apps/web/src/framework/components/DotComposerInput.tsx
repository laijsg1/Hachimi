import { useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent } from 'react'

export function DotComposerInput({ onSend }: { onSend: (text: string) => void }) {
  const [draft, setDraft] = useState('')
  const composing = useRef(false)

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const text = draft.trim()
    if (composing.current || !text) return
    onSend(text)
    setDraft('')
  }

  function handleEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return
    if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    event.preventDefault()
    event.currentTarget.form?.requestSubmit()
  }

  return (
    <form className="flex items-end gap-3 rounded-3xl border border-(--line) bg-(--surface) p-3" onSubmit={submit}>
      <textarea
        aria-label="任务"
        className="min-h-12 min-w-0 flex-1 resize-y rounded-xl px-2 py-2 text-base leading-6"
        rows={2}
        placeholder="告诉 Dot 你想做什么"
        value={draft}
        onChange={(event) => setDraft(event.currentTarget.value)}
        onCompositionStart={() => { composing.current = true }}
        onCompositionEnd={() => { composing.current = false }}
        onKeyDown={handleEnter}
      />
      <button
        type="submit"
        disabled={draft.trim() === ''}
        className="min-h-11 rounded-xl bg-(--accent) px-4 text-sm font-semibold text-(--on-accent) disabled:opacity-50"
      >
        发送
      </button>
    </form>
  )
}
