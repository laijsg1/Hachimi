import { useState } from 'react'
import type { TaskSource } from '@hachimi/protocol'
import { desktopRuntime } from '../framework/native/desktop-runtime.ts'
import { useTaskSource } from '../framework/sync/use-task-source.ts'
import type { useConversation } from '../framework/sync/use-conversation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { AssistantMarkdown } from './AssistantMarkdown.tsx'
import { TaskDirectoryPills } from './TaskThreadNavigation.tsx'

type Gateway = ReturnType<typeof useConversation>

export function TaskSourceCard({ sessionId, source, connection }: {
  sessionId?: string
  source?: TaskSource
  connection: Gateway['connection']
}) {
  const loaded = useTaskSource(connection, source ? undefined : sessionId)
  const selected = (source ?? loaded)?.selected
  if (!selected?.length) return null
  return <details className="task-source-card" open>
    <summary>继承的来源对话</summary>
    {selected.map(({ role, text }) => <blockquote key={role}>
      <strong>{role === 'user' ? '你' : 'Hachimi'}</strong>
      {role === 'assistant' ? <AssistantMarkdown text={text} quote /> : <p dir="auto">{text}</p>}
    </blockquote>)}
  </details>
}

export function canPickLocalDirectory(isDesktop: boolean, runtimeMode: 'local' | 'remote', pickDirectory?: () => Promise<string | null>) {
  return isDesktop && runtimeMode === 'local' && Boolean(pickDirectory)
}

export function TaskDirectory({ directories, value, onChange, disabled, localMode = false }: {
  directories: readonly string[]
  value: string
  onChange: (cwd: string) => void
  disabled: boolean
  localMode?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { isDesktop, pickDirectory } = desktopRuntime()
  const showPicker = canPickLocalDirectory(isDesktop, localMode ? 'local' : 'remote', pickDirectory)
  async function pick() {
    if (!pickDirectory) return
    setBusy(true)
    setError('')
    try {
      const path = await pickDirectory()
      if (path) onChange(path)
    } catch { setError('无法打开目录选择器') }
    finally { setBusy(false) }
  }

  return <>
    <TaskDirectoryPills directories={directories} current={value} onSelect={(cwd) => {
      if (!disabled) onChange(cwd === value ? '' : cwd)
    }} />
    <div className="task-directory-entry">
      <input type="text" className="dot-field" aria-label="项目目录" placeholder="项目目录（可选）"
        value={value} onChange={(event) => onChange(event.currentTarget.value)} disabled={disabled || busy}
        maxLength={4096} autoCapitalize="none" spellCheck={false} />
      {showPicker && <Button type="button" variant="outline" size="sm" disabled={disabled || busy}
        onClick={() => void pick()}>选择文件夹</Button>}
    </div>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </>
}
