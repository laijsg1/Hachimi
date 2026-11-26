import { useState } from 'react'
import type { MemoryKey } from '@hachimi/protocol'
import { Drawer } from '../framework/components/Drawer.tsx'
import { useMemory } from '../framework/sync/use-memory.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

const files = { soul: 'SOUL.md', user: 'USER.md', memory: 'MEMORY.md' } satisfies Record<MemoryKey, string>

export function MemoryCenter({ enabled, onClose }: { enabled: boolean; onClose: () => void }) {
  return (
    <Drawer title="记忆中心" side="right" wide onClose={onClose}>
      {enabled ? <MemoryEditor /> : <p className="px-5 text-sm text-muted-foreground">连接支持记忆的网关后可编辑。</p>}
    </Drawer>
  )
}

function MemoryEditor() {
  const [key, setKey] = useState<MemoryKey>('soul')
  const editor = useMemory(key)
  return (
    <div className="space-y-4 px-5 pb-6">
      <div className="flex flex-wrap gap-1" role="group" aria-label="记忆文件">
        {(['soul', 'user', 'memory'] as const).map((item) => (
          <Button type="button" variant="ghost" aria-pressed={item === key} key={item} onClick={() => setKey(item)}>
            {files[item]}
          </Button>
        ))}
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
        <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void editor.save() }}>
          <label className="grid gap-2 text-sm font-medium">
            {files[key]} 内容
            <textarea className="dot-field min-h-64 resize-y py-3" dir="auto" value={editor.content} maxLength={32768}
              readOnly={editor.busy} onChange={(event) => editor.edit(event.currentTarget.value)} />
          </label>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">版本 {editor.doc.revision}</span>
            <Button type="submit" className="rounded-full" disabled={editor.busy || !editor.connected || !editor.dirty}>保存记忆</Button>
          </div>
        </form>
      ) : editor.error ? (
        <Button type="button" variant="outline" onClick={editor.retry}>重试</Button>
      ) : <p role="status" className="text-sm text-muted-foreground">正在读取记忆…</p>}
    </div>
  )
}
