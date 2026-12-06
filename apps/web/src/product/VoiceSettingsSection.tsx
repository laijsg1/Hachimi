import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import type { VoiceConfigResponse, VoiceProviderMode, VoiceUpstreamProvider } from '@hachimi/protocol'
import { useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import type { ScopedConnection } from '../framework/storage.ts'
import { useVoiceConfig } from '../framework/sync/use-voice-config.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

const providerModes: readonly VoiceProviderMode[] = ['auto', 'broker', 'openai', 'gemini']
const providerModeKeys: Record<VoiceProviderMode, MessageKey> = {
  auto: 'settings.voice.mode.auto',
  broker: 'settings.voice.mode.broker',
  openai: 'settings.voice.mode.openai',
  gemini: 'settings.voice.mode.gemini',
}

const upstreamProviders: readonly VoiceUpstreamProvider[] = ['openai', 'gemini']
const upstreamProviderLabels: Record<VoiceUpstreamProvider, string> = {
  openai: 'OpenAI',
  gemini: 'Gemini',
}

function formatEffectiveSource(
  config: VoiceConfigResponse,
  t: ReturnType<typeof useI18n>['t'],
): string {
  const { effective, openai, gemini } = config
  if (effective.mode === 'unavailable' || effective.source === 'none') return t('settings.voice.unconfigured')
  if (effective.source === 'broker') return t('settings.voice.source.broker')
  if (effective.source === 'custom_openai') {
    return openai.last4
      ? t('settings.voice.source.customOpenaiLast4', { last4: openai.last4 })
      : t('settings.voice.source.customOpenai')
  }
  return gemini.last4
    ? t('settings.voice.source.customGeminiLast4', { last4: gemini.last4 })
    : t('settings.voice.source.customGemini')
}

function isValidApiKey(value: string): boolean {
  return value.length >= 4 && value.length <= 512 && /^[\x21-\x7e]+$/u.test(value)
}

function KeyField({
  label,
  placeholder,
  status,
  busy,
  onSave,
  onDelete,
}: {
  label: string
  placeholder: string
  status: VoiceConfigResponse['openai']
  busy: boolean
  onSave: (key: string) => Promise<boolean>
  onDelete: () => Promise<boolean>
}) {
  const { t } = useI18n()
  const [value, setValue] = useState('')
  const [validationError, setValidationError] = useState('')

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const trimmed = value.trim()
    if (!isValidApiKey(trimmed)) {
      setValidationError(t('settings.voice.keyInvalid'))
      return
    }
    setValidationError('')
    if (await onSave(trimmed)) {
      setValue('')
    }
  }

  return (
    <form className="settings-row flex-col items-stretch!" autoComplete="off" onSubmit={(event) => void submit(event)}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium">{label}</span>
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground">
            {status.configured && status.last4
              ? t('settings.voice.configuredLast4', { last4: status.last4 })
              : t('settings.voice.unconfigured')}
          </span>
          {status.configured && (
            <Button type="button" variant="ghost" size="sm" disabled={busy}
              aria-label={t('settings.voice.removeKeyAria', { label })} onClick={() => void onDelete()}>
              {t('settings.voice.remove')}
            </Button>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="password"
          className="dot-field min-w-0 flex-1"
          aria-label={label}
          placeholder={status.configured ? t('settings.voice.keyUpdatePlaceholder') : placeholder}
          autoComplete="new-password"
          maxLength={512}
          value={value}
          onChange={(event) => {
            setValue(event.currentTarget.value)
            if (validationError) setValidationError('')
          }}
        />
        <Button type="submit" variant="secondary" size="sm" disabled={busy || value.trim().length < 4}>
          {t('settings.voice.save')}
        </Button>
      </div>
      {validationError && <p role="alert" className="text-xs text-destructive">{validationError}</p>}
    </form>
  )
}

export function VoiceSettingsSection({ connection, connected }: {
  connection: ScopedConnection
  connected: boolean
}) {
  const { t } = useI18n()
  const { config, error, busy, loading, patchConfig, deleteKey } = useVoiceConfig(connection, connected)

  if (!connected) return null

  return (
    <section aria-labelledby="settings-voice">
      <h3 id="settings-voice" className="settings-group-label">{t('settings.voice.title')}</h3>
      <div className="settings-group">
        <div className="settings-row text-sm">
          <span>{t('settings.voice.effectiveLabel')}</span>
          <span className="text-muted-foreground">
            {config ? formatEffectiveSource(config, t) : loading ? t('settings.voice.loading') : t('settings.voice.unconfigured')}
          </span>
        </div>
        {config && (
          <>
            <label className="settings-row text-sm">
              {t('settings.voice.modeLabel')}
              {config.canManage ? (
                <span className="settings-select">
                  <span className="settings-select-value" aria-hidden="true">
                    <span>{t(providerModeKeys[config.provider])}</span>
                    <ChevronDown size={14} strokeWidth={1.65} />
                  </span>
                  <select aria-label={t('settings.voice.modeLabel')} disabled={busy} value={config.provider}
                    onChange={(event) => void patchConfig({ provider: event.currentTarget.value as VoiceProviderMode })}>
                    {providerModes.map((mode) => (
                      <option key={mode} value={mode}>{t(providerModeKeys[mode])}</option>
                    ))}
                  </select>
                </span>
              ) : (
                <span className="text-muted-foreground">{t(providerModeKeys[config.provider])}</span>
              )}
            </label>
            <label className="settings-row text-sm">
              {t('settings.voice.preferredLabel')}
              {config.canManage ? (
                <span className="settings-select">
                  <span className="settings-select-value" aria-hidden="true">
                    <span>{upstreamProviderLabels[config.preferredProvider]}</span>
                    <ChevronDown size={14} strokeWidth={1.65} />
                  </span>
                  <select aria-label={t('settings.voice.preferredLabel')} disabled={busy} value={config.preferredProvider}
                    onChange={(event) => void patchConfig({ preferredProvider: event.currentTarget.value as VoiceUpstreamProvider })}>
                    {upstreamProviders.map((provider) => (
                      <option key={provider} value={provider}>{upstreamProviderLabels[provider]}</option>
                    ))}
                  </select>
                </span>
              ) : (
                <span className="text-muted-foreground">{upstreamProviderLabels[config.preferredProvider]}</span>
              )}
            </label>
            {config.canManage ? (
              <>
                <KeyField
                  label="OpenAI API Key"
                  placeholder="sk-…"
                  status={config.openai}
                  busy={busy}
                  onSave={(openaiApiKey) => patchConfig({ openaiApiKey })}
                  onDelete={() => deleteKey('openai')}
                />
                <KeyField
                  label="Gemini API Key"
                  placeholder="AIza…"
                  status={config.gemini}
                  busy={busy}
                  onSave={(geminiApiKey) => patchConfig({ geminiApiKey })}
                  onDelete={() => deleteKey('gemini')}
                />
              </>
            ) : (
              <p className="settings-row text-xs text-muted-foreground">
                {t('settings.voice.managedByOwner')}
              </p>
            )}
          </>
        )}
        {error && <p role="alert" className="settings-row text-destructive">{error}</p>}
      </div>
    </section>
  )
}
