import { AlarmClock, Brain, Grid2X2, Info, LockKeyhole, Settings2, UserRound } from 'lucide-react'
import { Drawer } from '../framework/components/Drawer.tsx'
import { withdrawDataConsent } from '../framework/data-consent.ts'
import { useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import type { useAgyAuth } from '../framework/sync/use-agy-auth.ts'
import { useConversation } from '../framework/sync/use-conversation.ts'
import type { DrawerDesktopScreen } from './ActiveTasks.tsx'
import { AboutCenter } from './AboutCenter.tsx'
import { AccountCenter } from './AccountCenter.tsx'
import { AppsCenter } from './AppsCenter.tsx'
import { AutomationCenter } from './AutomationCenter.tsx'
import { ConnectionSettings } from './ConnectionSettings.tsx'
import { MemoryCenter } from './MemoryCenter.tsx'
import { VaultCenter } from './VaultCenter.tsx'

const workbenchSections = [
  { id: 'settings', titleKey: 'settings.title', Icon: Settings2 },
  { id: 'account', titleKey: 'settings.account.title', Icon: UserRound },
  { id: 'automation', titleKey: 'automation.title', Icon: AlarmClock },
  { id: 'apps', titleKey: 'apps.title', Icon: Grid2X2 },
  { id: 'vault', titleKey: 'vault.title', Icon: LockKeyhole },
  { id: 'memory', titleKey: 'memory.title', Icon: Brain },
  { id: 'about', titleKey: 'settings.about.title', Icon: Info },
] as const satisfies readonly { id: string; titleKey: MessageKey; Icon: typeof Settings2 }[]

export type WorkbenchSection = (typeof workbenchSections)[number]['id']

export function WorkbenchSettings({ section, agyAuth, desktopScreen, onSelect, onClose }: {
  section: WorkbenchSection
  agyAuth: ReturnType<typeof useAgyAuth>
  desktopScreen?: DrawerDesktopScreen
  onSelect: (section: WorkbenchSection) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const { preferences, connection, status, capabilities, remindersRevision, routinesRevision, heartbeatRevision, ambientRevision, appsRevision } = useConversation()
  const connected = status === 'connected'
  const titleKey = workbenchSections.find(({ id }) => id === section)?.titleKey ?? 'settings.title'
  const navigation = (
    <nav className="settings-nav" aria-label={t('settings.navLabel')}>
      {workbenchSections.map(({ id, titleKey: itemTitleKey, Icon }) => (
        <button type="button" key={id} className="settings-link"
          aria-current={id === section ? 'page' : undefined} onClick={() => onSelect(id)}>
          <Icon size={17} strokeWidth={1.65} aria-hidden="true" />{t(itemTitleKey)}
        </button>
      ))}
    </nav>
  )

  return (
    <Drawer title={t(titleKey)} side="center" sidebar={navigation} contentKey={section} onClose={onClose}>
      {section === 'settings' && <ConnectionSettings desktopScreen={desktopScreen} />}
      {section === 'account' && <AccountCenter agyAuth={agyAuth} />}
      {section === 'automation' && <AutomationCenter connection={connection} connected={connected} remindersRevision={remindersRevision}
        routinesRevision={routinesRevision} heartbeatRevision={heartbeatRevision} ambientRevision={ambientRevision} />}
      {section === 'apps' && <AppsCenter connection={connection} connected={connected} revision={appsRevision} />}
      {section === 'vault' && <VaultCenter connection={preferences} connected={connected} />}
      {section === 'memory' && <MemoryCenter enabled={Boolean(capabilities?.memoryEnabled)} />}
      {section === 'about' && <AboutCenter onWithdrawConsent={() => void withdrawDataConsent()} />}
    </Drawer>
  )
}
