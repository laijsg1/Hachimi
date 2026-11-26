import type { Session } from '@hachimi/protocol'
import { MessageCircle, Plus, Settings2 } from 'lucide-react'
import { Button } from '../framework/vendor/ui/button.tsx'

type Props = {
  sessions: readonly Session[]
  activeSessionId: string | null
  canCreate: boolean
  onCreate: () => void
  onSelect: (id: string) => void
  onSettings: () => void
}

export function DotSidebar({ sessions, activeSessionId, canCreate, onCreate, onSelect, onSettings }: Props) {
  return (
    <nav aria-label="会话导航" className="flex h-full min-h-0 flex-col gap-5 px-3 pt-3 pb-2">
      <Button
        type="button" variant="outline" className="h-11 w-full justify-start rounded-xl bg-transparent"
        disabled={!canCreate} onClick={onCreate}
      >
        <Plus size={16} aria-hidden="true" /> 新建会话
      </Button>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {sessions.length > 0 && (
          <>
            <h2 className="px-3 pb-1 text-xs font-medium text-muted-foreground">会话</h2>
            <ul>
              {sessions.map((session) => (
                <li key={session.id}>
                  <Button
                    type="button" variant="ghost" aria-current={activeSessionId === session.id ? 'page' : undefined}
                    className="h-11 w-full min-w-0 justify-start rounded-xl aria-[current=page]:bg-accent"
                    onClick={() => onSelect(session.id)}
                  >
                    <MessageCircle className="size-4 text-muted-foreground" aria-hidden="true" />
                    <span className="truncate">{session.title}</span>
                  </Button>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      <Button type="button" variant="ghost" className="h-11 w-full justify-start rounded-xl" onClick={onSettings}>
        <Settings2 size={16} aria-hidden="true" /> 连接设置
      </Button>
    </nav>
  )
}
