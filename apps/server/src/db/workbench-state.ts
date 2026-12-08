import type { DatabaseSync } from 'node:sqlite'
import { defaultFallbackLocale, sessionConfigSchema, supportedLocaleSchema } from '@hachimi/protocol'
import type { SessionConfig, SupportedLocale } from '@hachimi/protocol'
import { activeModelConfig } from '../model-catalog.ts'
import { transaction } from './database.ts'
import { readState, saveState } from './runtime-state.ts'
import { createSession } from './sessions.ts'

export function initializePrimary(db: DatabaseSync, now: number) {
  return transaction(db, () => {
    const saved = readState(db, 'primary_session_id')
    if (typeof saved === 'string') return saved
    const row = db.prepare(`
      SELECT id FROM sessions ORDER BY EXISTS (
        SELECT 1 FROM messages WHERE messages.session_id = sessions.id
      ) DESC, updated_at_ms DESC, rowid DESC LIMIT 1
    `).get()
    const id = typeof row?.id === 'string' ? row.id : createSession(db, 'Hachimi', now).id
    saveState(db, 'primary_session_id', id)
    db.prepare('UPDATE cron_jobs SET session_id = ? WHERE deleted_at_ms IS NULL').run(id)
    return id
  })
}

export function readSessionConfig(db: DatabaseSync): SessionConfig {
  const state = readState(db, 'primary.config')
  if (typeof state === 'string') {
    const saved = JSON.parse(state)
    const parsed = sessionConfigSchema.parse({ routingMode: saved.model || saved.thoughtLevel ? 'pinned' : 'auto', ...saved })
    const modelConfig = activeModelConfig(parsed.modelConfig)
    return modelConfig === parsed.modelConfig ? parsed : { ...parsed, modelConfig }
  }
  return {
    routingMode: 'auto', model: null, thoughtLevel: null, modelConfig: null, thoughtLevelConfig: null, providerVersion: null,
  }
}

export function saveSessionConfig(db: DatabaseSync, value: SessionConfig) {
  saveState(db, 'primary.config', JSON.stringify(value))
}

export function readUserLocale(db: DatabaseSync): SupportedLocale {
  const parsed = supportedLocaleSchema.safeParse(readState(db, 'user.locale'))
  return parsed.success ? parsed.data : defaultFallbackLocale
}

export function saveUserLocale(db: DatabaseSync, locale: SupportedLocale) {
  if (readState(db, 'user.locale') !== locale) saveState(db, 'user.locale', locale)
}

export function readBindingLocale(db: DatabaseSync, ownerKey: string, homeScope: string): { initial: SupportedLocale; notified: SupportedLocale } | undefined {
  const raw = readState(db, 'binding.locale:' + ownerKey)
  if (typeof raw !== 'string') return undefined
  const [scope, initialRaw, notifiedRaw] = raw.split(':')
  if (scope !== homeScope) return undefined
  const initial = supportedLocaleSchema.safeParse(initialRaw)
  const notified = supportedLocaleSchema.safeParse(notifiedRaw ?? initialRaw)
  if (!initial.success || !notified.success) return undefined
  return { initial: initial.data, notified: notified.data }
}

export function saveBindingLocale(db: DatabaseSync, ownerKey: string, homeScope: string, locale: SupportedLocale) {
  const existing = readBindingLocale(db, ownerKey, homeScope)
  const initial = existing?.initial ?? locale
  const next = `${homeScope}:${initial}:${locale}`
  if (readState(db, 'binding.locale:' + ownerKey) !== next) saveState(db, 'binding.locale:' + ownerKey, next)
}
