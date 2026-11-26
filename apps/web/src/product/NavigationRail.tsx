import { AlarmClock, Brain, Grid2X2, LockKeyhole, Settings2 } from 'lucide-react'
import { Button } from '../framework/vendor/ui/button.tsx'
import type { useConversation } from '../framework/sync/use-conversation.ts'
import { HachimiMark } from './HachimiMark.tsx'

export const workbenchSections = [
  { id: 'settings', label: '设置', title: '通用', Icon: Settings2 },
  { id: 'automation', label: '自动化', title: '自动化', Icon: AlarmClock },
  { id: 'apps', label: '应用', title: '应用', Icon: Grid2X2 },
  { id: 'vault', label: '保险库', title: '保险库', Icon: LockKeyhole },
  { id: 'memory', label: '记忆', title: '记忆', Icon: Brain },
] as const

export type WorkbenchSection = (typeof workbenchSections)[number]['id']
export type Destination = 'conversation' | WorkbenchSection

export function NavigationRail({ active, expanded, status, onSelect }: {
  active: Destination
  expanded: boolean
  status: ReturnType<typeof useConversation>['status']
  onSelect: (destination: Destination) => void
}) {
  const tools = [...workbenchSections.slice(1), workbenchSections[0]]
  return (
    <nav className="workbench-nav" data-expanded={expanded} aria-label="工作台导航">
      <Button type="button" variant="ghost" className="rail-item rail-conversation" title="对话" aria-label="对话"
        aria-current={active === 'conversation' ? 'page' : undefined} onClick={() => onSelect('conversation')}>
        <span className="rail-avatar">
          <HachimiMark className="size-10" />
          <span className="dot-connection rail-status" data-status={status} aria-hidden="true" />
        </span>
        {expanded && <span>对话</span>}
      </Button>
      <div className="rail-tools">
        {tools.map(({ id, label, Icon }) => (
          <Button type="button" key={id} variant="ghost" title={label} aria-label={label}
            aria-current={active === id ? 'page' : undefined}
            className={'rail-item ' + (id === 'settings' ? 'rail-settings' : '')} onClick={() => onSelect(id)}>
            <Icon aria-hidden="true" />{expanded && <span>{label}</span>}
          </Button>
        ))}
      </div>
    </nav>
  )
}
