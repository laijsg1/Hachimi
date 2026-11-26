import { Drawer } from '../framework/components/Drawer.tsx'
import { useConversation } from '../framework/sync/use-conversation.ts'
import { AppsCenter } from './AppsCenter.tsx'
import { AutomationCenter } from './AutomationCenter.tsx'
import { ConnectionSettings } from './ConnectionSettings.tsx'
import { MemoryCenter } from './MemoryCenter.tsx'
import { workbenchSections } from './NavigationRail.tsx'
import type { WorkbenchSection } from './NavigationRail.tsx'
import { VaultCenter } from './VaultCenter.tsx'

export function WorkbenchSettings({ section, onSelect, onClose }: {
  section: WorkbenchSection
  onSelect: (section: WorkbenchSection) => void
  onClose: () => void
}) {
  const { preferences, status, session, capabilities, routinesRevision, heartbeatRevision } = useConversation()
  const connected = status === 'connected'
  const title = workbenchSections.find(({ id }) => id === section)?.title
  const navigation = (
    <nav className="settings-nav" aria-label="管理分类">
      {workbenchSections.map(({ id, title, Icon }) => (
        <button type="button" key={id} className="settings-link"
          aria-current={id === section ? 'page' : undefined} onClick={() => onSelect(id)}>
          <Icon size={17} aria-hidden="true" />{title}
        </button>
      ))}
    </nav>
  )

  return (
    <Drawer title={title ?? '通用'} side="center" sidebar={navigation} contentKey={section} onClose={onClose}>
      {section === 'settings' && <ConnectionSettings onClose={onClose} />}
      {section === 'automation' && <AutomationCenter connection={preferences} connected={connected} sessionId={session?.id ?? null}
        routinesRevision={routinesRevision} heartbeatRevision={heartbeatRevision} />}
      {section === 'apps' && <AppsCenter connection={preferences} connected={connected} />}
      {section === 'vault' && <VaultCenter connection={preferences} connected={connected} />}
      {section === 'memory' && <MemoryCenter enabled={Boolean(capabilities?.memoryEnabled)} />}
    </Drawer>
  )
}
