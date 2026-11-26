import { AlarmClock, Brain, Grid2X2, LockKeyhole, MessageCircle, PanelLeft, Settings2 } from 'lucide-react'
import { Button } from '../framework/vendor/ui/button.tsx'

export type Destination = 'conversation' | 'automation' | 'apps' | 'vault' | 'memory' | 'settings'

const destinations = [
  ['conversation', '对话', MessageCircle],
  ['automation', '自动化', AlarmClock],
  ['apps', '应用', Grid2X2],
  ['vault', '保险库', LockKeyhole],
  ['memory', '记忆', Brain],
  ['settings', '设置', Settings2],
] as const

export function NavigationRail({ expanded, onExpand, onSelect }: {
  expanded: boolean
  onExpand?: () => void
  onSelect: (destination: Destination) => void
}) {
  return (
    <nav className="workbench-nav" data-expanded={expanded} aria-label="工作台导航">
      {onExpand && (
        <Button type="button" variant="ghost" size="icon" className="workbench-icon mb-3"
          aria-label={expanded ? '收起导航' : '展开导航'} aria-expanded={expanded} onClick={onExpand}>
          <PanelLeft aria-hidden="true" />
        </Button>
      )}
      {destinations.map(([id, label, Icon]) => (
        <Button type="button" key={id} variant="ghost" title={label} aria-label={label}
          aria-current={id === 'conversation' ? 'page' : undefined}
          className={'rail-item ' + (id === 'settings' ? 'mt-auto' : '')} onClick={() => onSelect(id)}>
          <Icon aria-hidden="true" />{expanded && <span>{label}</span>}
        </Button>
      ))}
    </nav>
  )
}
