import { useState } from 'react'
import type { MemoryKey } from '@hachimi/protocol'
import { useMemory } from '../framework/sync/use-memory.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { PixelArt } from './pixel-art/PixelArt.tsx'

const files = { soul: 'SOUL.md', user: 'USER.md', memory: 'MEMORY.md' } satisfies Record<MemoryKey, string>

export function MemoryCenter({ enabled }: { enabled: boolean }) {
  return enabled ? <MemoryEditor /> : <p className="text-sm text-muted-foreground">连接支持记忆的网关后可编辑。</p>
}

function MemoryEditor() {
  const [key, setKey] = useState<MemoryKey>('soul')
  const editor = useMemory(key)
  return (
    <div className="flex min-h-full flex-col gap-4">
      <div className="flex items-center justify-between gap-2">
        <div className="panel-segments" role="group" aria-label="记忆文件">
          {(['soul', 'user', 'memory'] as const).map((item) => (
            <Button type="button" variant="ghost" aria-pressed={item === key} key={item} onClick={() => setKey(item)}>
              {files[item]}
            </Button>
          ))}
        </div>
        <PixelArt name="reading" />
      </div>
      {editor.error && <p role="alert" className="text-sm text-destructive">{editor.error}</p>}
      {editor.stale && (
        <div className="rounded-xl bg-secondary p-3">
          <p role="alert" className="text-sm">这个文件已在其他位置更新。草稿仍在下方，重新加载会替换它。</p>
          <Button type="button" variant="outline" className="mt-2" disabled={editor.busy || !editor.connected}
            onClick={() => void editor.reload()}>重新加载</Button>
        </div>
      )}
      {editor.doc ? (
        <form className="settings-group flex flex-1 flex-col gap-3 p-4" onSubmit={(event) => { event.preventDefault(); void editor.save() }}>
          <label className="flex flex-1 flex-col gap-2 text-sm font-medium">
            {files[key]} 内容
            <textarea className="dot-field min-h-80 w-full flex-1 resize-y py-3 font-mono text-sm" dir="auto" value={editor.content} maxLength={32768}
              readOnly={editor.busy} onChange={(event) => editor.edit(event.currentTarget.value)} />
          </label>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span>版本 {editor.doc.revision}</span>
              <span role="status">{editor.saved ? '已保存' : ''}</span>
            </div>
            <Button type="submit" disabled={editor.busy || !editor.connected || !editor.dirty}>保存记忆</Button>
          </div>
        </form>
      ) : editor.error ? (
        <Button type="button" variant="outline" onClick={editor.retry}>重试</Button>
      ) : <p role="status" className="text-sm text-muted-foreground">正在读取记忆…</p>}
    </div>
  )
}
