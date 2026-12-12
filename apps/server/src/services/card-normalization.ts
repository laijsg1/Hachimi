import { randomUUID } from 'node:crypto'
import { messageCardInputSchema, messageCardSchema } from '@hachimi/protocol'
import type { CardAction, CardField, CardSource, MessageCard } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { isOwnedTaskThread } from '../db/subsession-supervisor.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { withRedactor } from './connector-redaction.ts'

export const maxCardsPerTurn = 4

function clampCardText(text: string, max: number) {
  return text.trim().slice(0, max).replace(/[\uD800-\uDBFF]$/u, '').trim()
}

export function createSafeRedactor(vault?: VaultStore, credentials?: readonly string[]) {
  let vaultLocked = vault?.status().status === 'locked'
  function fallback(text: string) {
    const raw = (credentials ?? []).flatMap((value) => [value, /^Bearer (.+)$/iu.exec(value)?.[1] ?? '']).filter(Boolean)
    const secrets = [...new Set(raw.flatMap((value) => [value, encodeURIComponent(value)]))]
      .sort((a, b) => b.length - a.length)
    for (const secret of secrets) text = text.replaceAll(secret, '[已隐藏]')
    return text
      .replace(/\bBearer[ \t]+[A-Za-z0-9._~+\/=-]+/giu, '[已隐藏]')
      .replace(/\bhch_dev_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/gu, '[已隐藏]')
  }
  function redact(text: string) {
    if (!vault || vaultLocked) return fallback(text)
    try {
      return withRedactor(vault, (r) => r(text), { allowUnconfigured: true, credentials })
    } catch {
      vaultLocked = true
      return fallback(text)
    }
  }
  return {
    redact,
    isVaultLocked: () => vaultLocked,
  }
}

export function normalizeShowCardInput(
  db: ReturnType<typeof openDatabase>,
  primarySessionId: string,
  rawInput: unknown,
  redact: (text: string) => string,
  options?: { defaultSource?: CardSource },
): { ok: true; card: MessageCard } | { ok: false; error: string } {
  const parsed = messageCardInputSchema.safeParse(rawInput)
  if (!parsed.success) return { ok: false, error: '卡片参数无效' }
  const data = parsed.data

  const clean = (value: string, max: number) => clampCardText(redact(value), max)

  let source: CardSource | undefined
  if (data.source) {
    if (isOwnedTaskThread(db, data.source.sessionId, primarySessionId)) {
      const title = clean(data.source.title, 160)
      if (title) {
        const repoName = typeof data.source.repoName === 'string'
          ? (clean(data.source.repoName, 160) || null)
          : data.source.repoName
        const branchLabel = typeof data.source.branchLabel === 'string'
          ? (clean(data.source.branchLabel, 160) || null)
          : data.source.branchLabel
        source = {
          kind: 'thread',
          sessionId: data.source.sessionId,
          title,
          ...(repoName !== undefined && { repoName }),
          ...(branchLabel !== undefined && { branchLabel }),
        }
      }
    }
  }
  if (!source && options?.defaultSource) {
    source = options.defaultSource
  }

  const title = data.title !== undefined ? (clean(data.title, 160) || undefined) : undefined
  const body = data.body !== undefined ? (clean(data.body, 1200) || undefined) : undefined

  const fields: CardField[] | undefined = data.fields
    ?.map((field) => ({
      label: clean(field.label, 60),
      value: clean(field.value, 240),
    }))
    .filter((field) => field.label.length > 0 && field.value.length > 0)

  let choice = data.choice
  if (choice) {
    const cleanOptions = choice.options
      .map((option) => {
        const label = clean(option.label, 120)
        const description = option.description !== undefined ? (clean(option.description, 240) || undefined) : undefined
        return {
          id: option.id,
          label,
          ...(description !== undefined && { description }),
          ...(option.recommended !== undefined && { recommended: option.recommended }),
        }
      })
      .filter((option) => option.label.length > 0)
    const submitLabel = choice.submitLabel !== undefined ? (clean(choice.submitLabel, 40) || undefined) : undefined
    choice = cleanOptions.length >= 2
      ? {
          mode: choice.mode,
          options: cleanOptions,
          ...(choice.allowOther !== undefined && { allowOther: choice.allowOther }),
          ...(submitLabel !== undefined && { submitLabel }),
        }
      : undefined
  }

  const actions: CardAction[] | undefined = data.actions?.flatMap((action): CardAction[] => {
    const label = clean(action.label, 80)
    if (!label) return []
    const variant = action.variant !== undefined ? { variant: action.variant } : {}
    if (action.kind === 'reply') {
      const text = clean(action.text, 1000)
      if (!text) return []
      return [{ id: action.id, kind: 'reply', label, text, ...variant }]
    }
    if (action.kind === 'open_thread') {
      if (!isOwnedTaskThread(db, action.threadSessionId, primarySessionId)) return []
      return [{ id: action.id, kind: 'open_thread', label, threadSessionId: action.threadSessionId, ...variant }]
    }
    if (redact(action.url) !== action.url) return []
    return [{ id: action.id, kind: 'open_url', label, url: action.url, ...variant }]
  })

  const candidate = {
    id: randomUUID(),
    ...(source && { source }),
    ...(title !== undefined && { title }),
    ...(body !== undefined && { body }),
    ...(fields && fields.length > 0 && { fields }),
    ...(choice && { choice }),
    ...(actions && actions.length > 0 && { actions }),
  }

  const validated = messageCardSchema.safeParse(candidate)
  if (!validated.success) return { ok: false, error: '卡片内容无效或引用的子会话不存在' }
  return { ok: true, card: validated.data }
}
