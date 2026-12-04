import { AlarmClock, Brain, Grid2X2, LockKeyhole, Settings2, UserRound } from 'lucide-react'
import { Drawer } from '../framework/components/Drawer.tsx'
import type { useAgyAuth } from '../framework/sync/use-agy-auth.ts'
import { useConversation } from '../framework/sync/use-conversation.ts'
import type { DrawerDesktopScreen } from './ActiveTasks.tsx'
import { AccountCenter } from './AccountCenter.tsx'
import { AppsCenter } from './AppsCenter.tsx'
import { AutomationCenter } from './AutomationCenter.tsx'
import { ConnectionSettings } from './ConnectionSettings.tsx'
import { MemoryCenter } from './MemoryCenter.tsx'
import { VaultCenter } from './VaultCenter.tsx'

const workbenchSections = [
  { id: 'settings', title: '通用', Icon: Settings2, UserRound },
  { id: 'account', title: '账号', Icon: UserRound },
  { id: 'automation', title: '自动化', Icon: AlarmClock },
  { id: 'apps', title: '应用', Icon: Grid2X2 },
  { id: 'vault', title: '保险库', Icon: LockKeyhole },
  { id: 'memory', title: '记忆', Icon: Brain },
] as const

export type WorkbenchSection = (typeof workbenchSections)[number]['id']

export function WorkbenchSettings({ section, agyAuth, desktopScreen, onSelect, onClose }: {
  section: WorkbenchSection
  agyAuth: ReturnType<typeof useAgyAuth>
  desktopScreen?: DrawerDesktopScreen
  onSelect: (section: WorkbenchSection) => void
  onClose: () => void
}) {
  const { preferences, connection, status, capabilities, remindersRevision, routinesRevision, heartbeatRevision, ambientRevision, appsRevision } = useConversation()
  const connected = status === 'connected'
  const title = workbenchSections.find(({ id }) => id === section)?.title
  const navigation = (
    <nav className="settings-nav" aria-label="管理分类">
      {workbenchSections.map(({ id, title, Icon }) => (
        <button type="button" key={id} className="settings-link"
          aria-current={id === section ? 'page' : undefined} onClick={() => onSelect(id)}>
          <Icon size={17} strokeWidth={1.65} aria-hidden="true" />{title}
        </button>
      ))}
    </nav>
  )

  return (
    <Drawer title={title ?? '通用'} side="center" sidebar={navigation} contentKey={section} onClose={onClose}>
      {section === 'settings' && <ConnectionSettings desktopScreen={desktopScreen} />}
      {section === 'account' && <AccountCenter agyAuth={agyAuth} />}
      {section === 'automation' && <AutomationCenter connection={connection} connected={connected} remindersRevision={remindersRevision}
        routinesRevision={routinesRevision} heartbeatRevision={heartbeatRevision} ambientRevision={ambientRevision} />}
      {section === 'apps' && <AppsCenter connection={connection} connected={connected} revision={appsRevision} />}
      {section === 'vault' && <VaultCenter connection={preferences} connected={connected} />}
      {section === 'memory' && <MemoryCenter enabled={Boolean(capabilities?.memoryEnabled)} />}
    </Drawer>
  )
}
