import { useState } from 'react'
import type { MemoryCategory } from '@hachimi/protocol'
import { useMemory } from '../framework/sync/use-memory.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

const filters = ['全部', '回应风格', '个人偏好', '背景与事项'] as const
const group = {
  response_style: '回应风格', preference: '个人偏好', user_profile: '背景与事项', ongoing_fact: '背景与事项',
} satisfies Record<MemoryCategory, (typeof filters)[number]>

export function MemoryCenter({ enabled }: { enabled: boolean }) {
  return enabled ? <MemoryItems /> : <p className="text-sm text-muted-foreground">连接支持记忆的网关后可查看。</p>
}

function MemoryItems() {
  const [filter, setFilter] = useState<(typeof filters)[number]>('全部')
  const { items, error, connected, retry, forgetting, forgetError, forget } = useMemory()
  const visible = items?.filter(({ category }) => filter === '全部' || group[category] === filter)
  return (
    <div className="flex min-h-full flex-col items-start gap-4">
      <div className="panel-segments flex-wrap" role="group" aria-label="记忆分类">
        {filters.map((value) => (
          <Button type="button" variant="ghost" aria-pressed={value === filter} key={value} onClick={() => setFilter(value)}>
            {value}
          </Button>
        ))}
      </div>
      {error && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-destructive">{error}</p>
          <Button type="button" variant="outline" disabled={!connected} onClick={retry}>重试</Button>
        </div>
      )}
      {forgetError && <p role="alert" className="text-sm text-destructive">{forgetError}</p>}
      {visible?.length ? (
        <ul className="grid w-full gap-2" aria-label="记忆条目">
          {visible.map(({ id, category, content }) => (
            <li key={id} className="settings-group p-3">
              <div className="flex items-center justify-between">
                <p className="text-xs text-muted-foreground">{group[category]}</p>
                <Button type="button" variant="ghost" size="sm" disabled={!connected || Boolean(forgetting)}
                  onClick={() => void forget(id)}>{forgetting === id ? '正在忘掉…' : '忘掉'}</Button>
              </div>
              <p className="mt-1 whitespace-pre-wrap break-words text-sm" dir="auto">{content}</p>
            </li>
          ))}
        </ul>
      ) : !error && <p role="status" className="text-sm text-muted-foreground">
        {items ? '暂无记忆' : connected ? '正在读取记忆…' : '连接网关后可读取记忆。'}
      </p>}
      <p className="mt-auto text-xs text-muted-foreground">通过对话让 Hachimi 记住或忘掉内容</p>
    </div>
  )
}
