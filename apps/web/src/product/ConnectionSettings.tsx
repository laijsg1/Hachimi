import { useState } from 'react'
import type { LanguagePreference } from '@hachimi/protocol'
import { ChevronDown, Monitor } from 'lucide-react'
import { LOCALE_REGISTRY, getLocaleMeta, useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import type { RuntimeMode, Theme } from '../framework/storage.ts'
import { conversationActions, useConversation } from '../framework/sync/use-conversation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import type { DrawerDesktopScreen } from './ActiveTasks.tsx'
import { ConnectionStatus } from './ConnectionStatus.tsx'
import { RemotePairing } from './RemotePairing.tsx'
import { PairingDevicesSection } from './PairingDevicesSection.tsx'
import { VoiceSettingsSection } from './VoiceSettingsSection.tsx'
import { PixelArt } from './pixel-art/PixelArt.tsx'

function AgySetup() {
  const { t } = useI18n()
  const { pending, progress, error } = useConversation().agyInstall

  return (
    <div className="settings-row flex-wrap">
      <Button type="button" className="rounded-full" disabled={pending} onClick={() => void conversationActions.installAgy()}>{t('settings.localGateway.autoInstallAgy')}</Button>
      {pending && <p role="status" className="text-muted-foreground">{progress}</p>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </div>
  )
}

const modeKeys: Record<RuntimeMode, MessageKey> = {
  local: 'settings.mode.local',
  remote: 'settings.mode.remote',
}

export function RuntimeModeSection({ runtimeMode, onSwitch }: {
  runtimeMode: RuntimeMode
  onSwitch: (mode: RuntimeMode) => void
}) {
  const { t } = useI18n()
  const [pendingMode, setPendingMode] = useState<RuntimeMode | null>(null)
  return (
    <section aria-labelledby="settings-mode">
      <h3 id="settings-mode" className="settings-group-label">{t('settings.mode.title')}</h3>
      <div className="settings-mode-switch" role="group" aria-labelledby="settings-mode">
        {(['remote', 'local'] as const).map((mode) => (
          <button type="button" key={mode} aria-pressed={runtimeMode === mode}
            onClick={() => {
              if (runtimeMode === mode) setPendingMode(null)
              else setPendingMode(mode)
            }}>{t(modeKeys[mode])}</button>
        ))}
      </div>
      <p className="mt-2 text-xs text-muted-foreground">{t('settings.mode.description')}</p>
      {pendingMode && pendingMode !== runtimeMode && (
        <div className="settings-group mt-2">
          <div className="settings-row flex-wrap">
            <span className="text-sm text-muted-foreground">{t('settings.mode.switchWarning', { mode: t(modeKeys[pendingMode]) })}</span>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="destructive" size="sm" className="rounded-full" onClick={() => {
                const target = pendingMode
                setPendingMode(null)
                onSwitch(target)
              }}>{t('settings.mode.confirmSwitch')}</Button>
              <Button type="button" variant="ghost" size="sm" className="rounded-full"
                onClick={() => setPendingMode(null)}>{t('common.cancel')}</Button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}

export function ConnectionSettings({ desktopScreen }: { desktopScreen?: DrawerDesktopScreen } = {}) {
  const view = useConversation()
  const { preference, t, setLanguage } = useI18n()
  const { status, preferences, connection, isDesktop, runtimeMode, localGateway, agyInstall } = view
  const localMode = isDesktop && runtimeMode === 'local'
  const themes = {
    light: t('settings.theme.light'),
    dark: t('settings.theme.dark'),
    system: t('settings.theme.system'),
  } satisfies Record<Theme, string>
  const languageLabel = preference === 'system' ? t('settings.language.system') : getLocaleMeta(preference).nativeLabel

  return (
    <div className="space-y-5">
      {isDesktop && <RuntimeModeSection runtimeMode={runtimeMode} onSwitch={(mode) => void conversationActions.switchMode(mode)} />}
      {localMode ? (
        <section className="settings-group" aria-label={t('settings.localGateway.label')}>
          <div className="settings-row">
            <span className="gateway-icon"><PixelArt name="launcher" /></span>
            <div className="grid min-w-0 flex-1 gap-1">
              <span>{t('settings.localGateway.macTitle')}</span>
              <ConnectionStatus status={status} />
              <span className="break-all text-xs text-muted-foreground">{localGateway.agyPath ?? t('settings.localGateway.agyMissing')}</span>
            </div>
            {localGateway.error && <Button type="button" variant="secondary" className="rounded-full"
              onClick={() => void conversationActions.switchMode('local')}>{t('settings.localGateway.restart')}</Button>}
          </div>
          {(agyInstall.pending || (localGateway.running && !localGateway.agyPath)) && <AgySetup />}
          {localGateway.error && <p role="alert" className="settings-row text-destructive">{localGateway.error}</p>}
        </section>
      ) : <RemotePairing view={view} />}
      {status === 'connected' &&
        <PairingDevicesSection connection={connection} localGateway={localGateway} localMode={localMode} remoteOwner={view.remoteProfile?.role === 'owner'} />}
      <VoiceSettingsSection connection={connection} connected={status === 'connected'} />
      {desktopScreen && (() => {
        const desktopLabel = desktopScreen.transport === 'screencast' ? t('desktop.builtinBrowser') : t('desktop.cloudDesktop')
        return (
          <section aria-labelledby="settings-desktop">
            <h3 id="settings-desktop" className="settings-group-label">{t('settings.workspace.title')}</h3>
            <div className="settings-group">
              <div className="settings-row text-sm">
                <div className="flex min-w-0 items-center gap-2.5">
                  <Monitor size={16} strokeWidth={1.65} aria-hidden="true" className="text-muted-foreground" />
                  <span>{desktopLabel}</span>
                </div>
                <Button type="button" variant="secondary" size="sm" aria-label={t('settings.workspace.openTarget', { target: desktopLabel })}
                  aria-expanded={desktopScreen.opened} disabled={desktopScreen.busy}
                  onClick={desktopScreen.onOpen}>{t('settings.workspace.open')}</Button>
              </div>
            </div>
          </section>
        )
      })()}
      <section aria-labelledby="settings-appearance">
        <h3 id="settings-appearance" className="settings-group-label">{t('settings.appearance.title')}</h3>
        <div className="settings-group">
          <label className="settings-row text-sm">
            {t('settings.theme.label')}
            <span className="theme-picker">
              <span className="theme-picker-value" aria-hidden="true">
                <span>{themes[preferences.theme]}</span>
                <ChevronDown size={14} strokeWidth={1.65} />
              </span>
              <select aria-label={t('settings.theme.label')} value={preferences.theme}
                onChange={(event) => conversationActions.setTheme(event.currentTarget.value as Theme)}>
                {(['system', 'light', 'dark'] as const).map((theme) => <option key={theme} value={theme}>{themes[theme]}</option>)}
              </select>
            </span>
          </label>
          <label className="settings-row text-sm">
            {t('settings.language.label')}
            <span className="theme-picker">
              <span className="theme-picker-value" aria-hidden="true">
                <span>{languageLabel}</span>
                <ChevronDown size={14} strokeWidth={1.65} />
              </span>
              <select aria-label={t('settings.language.label')} value={preference}
                onChange={(event) => setLanguage(event.currentTarget.value as LanguagePreference)}>
                <option value="system">{t('settings.language.system')}</option>
                {LOCALE_REGISTRY.map((entry) => (
                  <option key={entry.code} value={entry.code}>{entry.nativeLabel}</option>
                ))}
              </select>
            </span>
          </label>
        </div>
      </section>
    </div>
  )
}
