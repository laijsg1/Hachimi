import type { openDatabase } from '../db/database.ts'
import type {
  VoiceConfigPatch, VoiceConfigResponse, VoiceProviderMode, VoiceUpstreamProvider,
} from '@hachimi/protocol'
import { voiceProviderModeSchema, voiceUpstreamProviderSchema } from '@hachimi/protocol'
import { z } from 'zod'
import { getAppSetting, saveAppSetting } from '../db/apps.ts'
import { vaultState } from '../db/broker.ts'
import { VaultError } from '../security/vault-store.ts'
import type { VaultStore } from '../security/vault-store.ts'
import type { AuthPrincipal } from './auth.ts'
import { connectorCredentials, connectorCredentialSchema } from './connector-credentials.ts'
import type { ConnectorCredential } from './connector-credentials.ts'

const settingKey = 'voice_stt_config_v1'

const providerBindings = {
  openai: { id: 'voice_openai', binding: 'openai|https://api.openai.com' },
  gemini: { id: 'voice_gemini', binding: 'gemini|https://generativelanguage.googleapis.com' },
} as const

const storedKeySchema = z.strictObject({
  credential: connectorCredentialSchema,
  last4: z.string().length(4),
  epoch: z.number().int().nonnegative(),
})

const storedConfigSchema = z.strictObject({
  provider: voiceProviderModeSchema.default('auto'),
  preferredProvider: voiceUpstreamProviderSchema.default('openai'),
  openai: storedKeySchema.optional(),
  gemini: storedKeySchema.optional(),
})

type StoredKey = z.infer<typeof storedKeySchema>
type StoredConfig = z.infer<typeof storedConfigSchema>

export class VoiceServiceError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string) {
    super(code)
    this.status = status
    this.code = code
  }
}

export function voiceConfigError(error: unknown) {
  if (error instanceof VoiceServiceError) return error
  if (error instanceof VaultError) return new VoiceServiceError(error.status, error.code)
}

export type VoiceRoute =
  | { mode: 'unavailable'; source: 'none'; provider: 'none' }
  | { mode: 'ai_stream'; source: 'custom_openai'; provider: 'openai'; readKey: () => string }
  | { mode: 'ai_stream'; source: 'custom_gemini'; provider: 'gemini'; readKey: () => string }
  | { mode: 'ai_stream'; source: 'broker'; provider: VoiceUpstreamProvider }

type EffectiveInfo = VoiceConfigResponse['effective']

function defaultStoredConfig(): StoredConfig {
  return { provider: 'auto', preferredProvider: 'openai' }
}

function readStoredConfig(db: ReturnType<typeof openDatabase>): StoredConfig {
  try {
    const raw = getAppSetting(db, settingKey)
    if (raw === undefined) return defaultStoredConfig()
    const parsed = storedConfigSchema.safeParse(raw)
    return parsed.success ? parsed.data : defaultStoredConfig()
  } catch {
    return defaultStoredConfig()
  }
}

function resolveEffective(
  provider: VoiceProviderMode,
  preferredProvider: VoiceUpstreamProvider,
  openaiReady: boolean,
  geminiReady: boolean,
  brokerReady: boolean,
): EffectiveInfo {
  const unavailable: EffectiveInfo = { mode: 'unavailable', source: 'none', provider: 'none' }
  if (provider === 'broker') {
    return brokerReady ? { mode: 'ai_stream', source: 'broker', provider: preferredProvider } : unavailable
  }
  if (provider === 'openai') {
    return openaiReady ? { mode: 'ai_stream', source: 'custom_openai', provider: 'openai' } : unavailable
  }
  if (provider === 'gemini') {
    return geminiReady ? { mode: 'ai_stream', source: 'custom_gemini', provider: 'gemini' } : unavailable
  }
  const has = { openai: openaiReady, gemini: geminiReady }
  const secondary: VoiceUpstreamProvider = preferredProvider === 'openai' ? 'gemini' : 'openai'
  if (has[preferredProvider]) {
    return {
      mode: 'ai_stream',
      source: preferredProvider === 'openai' ? 'custom_openai' : 'custom_gemini',
      provider: preferredProvider,
    }
  }
  if (has[secondary]) {
    return {
      mode: 'ai_stream',
      source: secondary === 'openai' ? 'custom_openai' : 'custom_gemini',
      provider: secondary,
    }
  }
  if (brokerReady) return { mode: 'ai_stream', source: 'broker', provider: preferredProvider }
  return unavailable
}

export function createVoiceConfig({ db, vault, brokerIssuer }: {
  db: ReturnType<typeof openDatabase>
  vault: VaultStore
  brokerIssuer?: string
}) {
  const credentials = connectorCredentials(vault)

  function readState() {
    const stored = readStoredConfig(db)
    let vaultReady = false
    let recordIds = new Set<string>()
    let epoch = -1
    try {
      const status = vault.status()
      vaultReady = status.status === 'ready'
      if (vaultReady) {
        recordIds = new Set(status.records.map((record) => record.recordId))
        epoch = vaultState(db).epoch
      }
    } catch {
      vaultReady = false
    }
    const isActive = (entry: StoredKey | undefined): entry is StoredKey =>
      Boolean(entry && vaultReady && entry.epoch === epoch && recordIds.has(entry.credential.recordId))

    const openaiEntry = isActive(stored.openai) ? stored.openai : undefined
    const geminiEntry = isActive(stored.gemini) ? stored.gemini : undefined
    const brokerReady = Boolean(brokerIssuer && vaultReady)
    const effective = resolveEffective(
      stored.provider,
      stored.preferredProvider,
      Boolean(openaiEntry),
      Boolean(geminiEntry),
      brokerReady,
    )
    return { stored, openaiEntry, geminiEntry, effective }
  }

  function getConfig(principal: AuthPrincipal): VoiceConfigResponse {
    const { stored, openaiEntry, geminiEntry, effective } = readState()
    return {
      provider: stored.provider,
      preferredProvider: stored.preferredProvider,
      openai: { configured: Boolean(openaiEntry), last4: openaiEntry ? openaiEntry.last4 : null },
      gemini: { configured: Boolean(geminiEntry), last4: geminiEntry ? geminiEntry.last4 : null },
      broker: { configured: Boolean(brokerIssuer), issuer: brokerIssuer ?? null },
      effective,
      canManage: principal.role === 'owner',
    }
  }

  function resolveRoute(): VoiceRoute {
    const { openaiEntry, geminiEntry, effective } = readState()
    if (effective.source === 'custom_openai' && openaiEntry) {
      const meta = providerBindings.openai
      return {
        mode: 'ai_stream',
        source: 'custom_openai',
        provider: 'openai',
        readKey: () => credentials.use(openaiEntry.credential, meta.id, meta.binding, (value) => value),
      }
    }
    if (effective.source === 'custom_gemini' && geminiEntry) {
      const meta = providerBindings.gemini
      return {
        mode: 'ai_stream',
        source: 'custom_gemini',
        provider: 'gemini',
        readKey: () => credentials.use(geminiEntry.credential, meta.id, meta.binding, (value) => value),
      }
    }
    if (effective.source === 'broker' && effective.provider !== 'none') {
      return { mode: 'ai_stream', source: 'broker', provider: effective.provider }
    }
    return { mode: 'unavailable', source: 'none', provider: 'none' }
  }

  function patchConfig(patch: VoiceConfigPatch, principal: AuthPrincipal): VoiceConfigResponse {
    if (principal.role !== 'owner') throw new VoiceServiceError(403, 'forbidden')
    const writingKeys = patch.openaiApiKey !== undefined || patch.geminiApiKey !== undefined
    if (writingKeys) vault.assertReady()

    const current = readStoredConfig(db)
    const next: StoredConfig = {
      provider: patch.provider ?? current.provider,
      preferredProvider: patch.preferredProvider ?? current.preferredProvider,
      ...(current.openai ? { openai: current.openai } : {}),
      ...(current.gemini ? { gemini: current.gemini } : {}),
    }

    const epoch = writingKeys ? vaultState(db).epoch : 0
    const written: ConnectorCredential[] = []
    const replaced: ConnectorCredential[] = []

    const applyKey = (provider: VoiceUpstreamProvider, rawKey: string | undefined) => {
      if (rawKey === undefined) return
      const meta = providerBindings[provider]
      const credential = credentials.write(meta.id, meta.binding, rawKey)
      written.push(credential)
      const prior = next[provider]
      if (prior) replaced.push(prior.credential)
      next[provider] = { credential, last4: rawKey.slice(-4), epoch }
    }

    try {
      applyKey('openai', patch.openaiApiKey)
      applyKey('gemini', patch.geminiApiKey)
      saveAppSetting(db, settingKey, next)
    } catch (error) {
      for (const credential of written) credentials.remove(credential)
      throw error
    }

    for (const credential of replaced) credentials.remove(credential)
    return getConfig(principal)
  }

  function deleteKey(provider: VoiceUpstreamProvider, principal: AuthPrincipal): VoiceConfigResponse {
    if (principal.role !== 'owner') throw new VoiceServiceError(403, 'forbidden')
    vault.assertReady()
    const current = readStoredConfig(db)
    const prior = current[provider]
    if (!prior) return getConfig(principal)

    const next: StoredConfig = {
      provider: current.provider,
      preferredProvider: current.preferredProvider,
      ...(provider !== 'openai' && current.openai ? { openai: current.openai } : {}),
      ...(provider !== 'gemini' && current.gemini ? { gemini: current.gemini } : {}),
    }
    saveAppSetting(db, settingKey, next)
    credentials.remove(prior.credential)
    return getConfig(principal)
  }

  return { getConfig, patchConfig, deleteKey, resolveRoute }
}
