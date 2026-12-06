import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import type { VoiceConfigResponse, VoiceProviderMode, VoiceUpstreamProvider } from '@hachimi/protocol'
import type { ScopedConnection } from '../framework/storage.ts'
import { useVoiceConfig } from '../framework/sync/use-voice-config.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

const providerModes: readonly VoiceProviderMode[] = ['auto', 'broker', 'openai', 'gemini']
const providerModeLabels: Record<VoiceProviderMode, string> = {
  auto: '自动',
  broker: '托管服务',
  openai: 'OpenAI',
  gemini: 'Gemini',
}

const upstreamProviders: readonly VoiceUpstreamProvider[] = ['openai', 'gemini']
const upstreamProviderLabels: Record<VoiceUpstreamProvider, string> = {
  openai: 'OpenAI',
  gemini: 'Gemini',
}

function formatEffectiveSource(config: VoiceConfigResponse): string {
  const { effective, openai, gemini } = config
  if (effective.mode === 'unavailable' || effective.source === 'none') return '未配置'
  if (effective.source === 'broker') return '托管服务'
  if (effective.source === 'custom_openai') {
    return openai.last4 ? `自定义 OpenAI（尾号 ${openai.last4}）` : '自定义 OpenAI'
  }
  return gemini.last4 ? `自定义 Gemini（尾号 ${gemini.last4}）` : '自定义 Gemini'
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
  const [value, setValue] = useState('')
  const [validationError, setValidationError] = useState('')

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const trimmed = value.trim()
    if (!isValidApiKey(trimmed)) {
      setValidationError('密钥格式无效（需 4–512 位可见 ASCII 字符，不含空格）。')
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
            {status.configured && status.last4 ? `已配置 (••••${status.last4})` : '未配置'}
          </span>
          {status.configured && (
            <Button type="button" variant="ghost" size="sm" disabled={busy}
              aria-label={'移除 ' + label} onClick={() => void onDelete()}>
              移除
            </Button>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="password"
          className="dot-field min-w-0 flex-1"
          aria-label={label}
          placeholder={status.configured ? '输入新密钥以更新' : placeholder}
          autoComplete="new-password"
          maxLength={512}
          value={value}
          onChange={(event) => {
            setValue(event.currentTarget.value)
            if (validationError) setValidationError('')
          }}
        />
        <Button type="submit" variant="secondary" size="sm" disabled={busy || value.trim().length < 4}>
          保存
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
  const { config, error, busy, loading, patchConfig, deleteKey } = useVoiceConfig(connection, connected)

  if (!connected) return null

  return (
    <section aria-labelledby="settings-voice">
      <h3 id="settings-voice" className="settings-group-label">语音识别</h3>
      <div className="settings-group">
        <div className="settings-row text-sm">
          <span>当前生效</span>
          <span className="text-muted-foreground">
            {config ? formatEffectiveSource(config) : loading ? '读取中…' : '未配置'}
          </span>
        </div>
        {config && (
          <>
            <label className="settings-row text-sm">
              引擎模式
              {config.canManage ? (
                <span className="settings-select">
                  <span className="settings-select-value" aria-hidden="true">
                    <span>{providerModeLabels[config.provider]}</span>
                    <ChevronDown size={14} strokeWidth={1.65} />
                  </span>
                  <select aria-label="引擎模式" disabled={busy} value={config.provider}
                    onChange={(event) => void patchConfig({ provider: event.currentTarget.value as VoiceProviderMode })}>
                    {providerModes.map((mode) => (
                      <option key={mode} value={mode}>{providerModeLabels[mode]}</option>
                    ))}
                  </select>
                </span>
              ) : (
                <span className="text-muted-foreground">{providerModeLabels[config.provider]}</span>
              )}
            </label>
            <label className="settings-row text-sm">
              首选服务
              {config.canManage ? (
                <span className="settings-select">
                  <span className="settings-select-value" aria-hidden="true">
                    <span>{upstreamProviderLabels[config.preferredProvider]}</span>
                    <ChevronDown size={14} strokeWidth={1.65} />
                  </span>
                  <select aria-label="首选服务" disabled={busy} value={config.preferredProvider}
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
                当前为普通配对设备，语音引擎与自定义密钥仅主设备可管理。
              </p>
            )}
          </>
        )}
        {error && <p role="alert" className="settings-row text-destructive">{error}</p>}
      </div>
    </section>
  )
}
