// eslint-disable-next-line hachimi/no-product-effect -- observe settings-nav horizontal overflow and scroll active tab into view
import { useCallback, useEffect, useRef } from 'react'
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
  const { t, locale } = useI18n()
  const { preferences, connection, status, capabilities, remindersRevision, routinesRevision, ambientRevision, appsRevision } = useConversation()
  const navRef = useRef<HTMLElement>(null)

  const syncOverflow = useCallback(() => {
    const nav = navRef.current
    if (!nav) return
    nav.toggleAttribute('data-overflow-left', nav.scrollLeft > 2)
    nav.toggleAttribute('data-overflow-right', nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 2)
  }, [])

  useEffect(() => {
    const nav = navRef.current
    if (!nav) return
    syncOverflow()
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncOverflow) : null
    observer?.observe(nav)
    nav.addEventListener('scroll', syncOverflow, { passive: true })
    return () => {
      observer?.disconnect()
      nav.removeEventListener('scroll', syncOverflow)
    }
  }, [syncOverflow])

  useEffect(() => {
    const nav = navRef.current
    if (!nav) return
    syncOverflow()
    if (nav.scrollWidth <= nav.clientWidth) return
    const active = nav.querySelector<HTMLElement>('[aria-current="page"]')
    if (!active) return
    const targetLeft = Math.max(0, Math.min(nav.scrollWidth - nav.clientWidth, active.offsetLeft - (nav.clientWidth - active.offsetWidth) / 2))
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    nav.scrollTo({ left: targetLeft, behavior: reduced ? 'auto' : 'smooth' })
  }, [section, locale, syncOverflow])

  const connected = status === 'connected'
  const titleKey = workbenchSections.find(({ id }) => id === section)?.titleKey ?? 'settings.title'
  const navigation = (
    <nav ref={navRef} className="settings-nav" aria-label={t('settings.navLabel')}>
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
        routinesRevision={routinesRevision} />}
      {section === 'apps' && <AppsCenter connection={connection} connected={connected} revision={appsRevision} ambientRevision={ambientRevision} />}
      {section === 'vault' && <VaultCenter connection={preferences} connected={connected} />}
      {section === 'memory' && <MemoryCenter enabled={Boolean(capabilities?.memoryEnabled)} connection={connection}
        connected={connected} ambientRevision={ambientRevision} />}
      {section === 'about' && <AboutCenter onWithdrawConsent={() => void withdrawDataConsent()} />}
    </Drawer>
  )
}
