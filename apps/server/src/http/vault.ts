import type { IncomingMessage, ServerResponse } from 'node:http'
import { vaultEntryCreateSchema, vaultEntryPatchSchema, vaultGrantSchema, vaultTemplateCreateSchema, vaultTemplatePatchSchema } from '@hachimi/protocol'
import { z } from 'zod'
import type { Gateway } from '../services/gateway.ts'
import { vaultOperationError } from '../services/vault-operations.ts'
import { localizeHttpError, sendLocalizedError } from './http-i18n.ts'
import { readJson, sendJson } from './json.ts'

const resetConfirmation = z.strictObject({ confirm: z.literal('reset_locked_vault') })

const entryFieldErrors = new Map<string, { code: string; message: string }>([
  ['siteOrigin', { code: 'vault_entry_site_origin_invalid', message: '站点地址无效，请输入合法的 http:// 或 https:// 地址' }],
  ['totpSeed', { code: 'vault_entry_totp_seed_invalid', message: 'TOTP 种子无效，请输入合法的 Base32 密钥' }],
  ['label', { code: 'vault_entry_label_invalid', message: '凭据标签无效，请检查长度与字符' }],
  ['username', { code: 'vault_entry_username_invalid', message: '用户名无效，请检查长度与字符' }],
  ['password', { code: 'vault_entry_password_invalid', message: '登录密码无效，请检查长度' }],
  ['secret', { code: 'vault_entry_secret_invalid', message: 'API 密钥无效，不能包含空白或非 ASCII 字符' }],
])

class VaultValidationError extends Error {
  readonly code: string
  readonly field?: string
  readonly localized: string

  constructor(code: string, localized: string, field?: string) {
    super(localized)
    this.code = code
    this.field = field
    this.localized = localized
  }
}

async function readVaultJson<Value>(request: IncomingMessage, schema: z.ZodType<Value>): Promise<Value> {
  const raw = await readJson(request, z.unknown())
  const parsed = schema.safeParse(raw)
  if (parsed.success) return parsed.data
  const issue = parsed.error.issues.find((item) => typeof item.path[0] === 'string' && entryFieldErrors.has(item.path[0]))
  const field = typeof issue?.path[0] === 'string' ? issue.path[0] : undefined
  const spec = field ? entryFieldErrors.get(field) : undefined
  const code = spec?.code ?? 'vault_entry_fields_invalid'
  const message = spec?.message ?? '凭据字段无效，请检查输入后重试'
  throw new VaultValidationError(code, localizeHttpError(message, request), field)
}

export function isVaultOps(path: string, method: string | undefined) {
  return method === 'POST' && (path === '/api/vault/rotate' || path === '/api/vault/reset-locked')
}

export async function vaultRoute(request: IncomingMessage, response: ServerResponse, gateway: Gateway, path: string) {
  const { vault } = gateway
  try {
    if (isVaultOps(path, request.method)) {
      if (path === '/api/vault/rotate') return sendJson(response, 200, vault.rotate())
      await readJson(request, resetConfirmation)
      return sendJson(response, 200, vault.resetLockedStore())
    }
    if (request.method === 'GET' && path === '/api/vault/status') return sendJson(response, 200, vault.status())
    const entryId = /^\/api\/vault\/entries\/([a-f0-9-]{36})$/u.exec(path)?.[1]
    const template = /^\/api\/vault\/templates\/([a-f0-9-]{36})(\/grant)?$/u.exec(path)
    if (path === '/api/vault/entries' || entryId) return await entriesRoute(request, response, vault.entries, entryId)
    if (path === '/api/vault/templates' || template?.[1]) {
      return await templatesRoute(request, response, vault.templates, template?.[1], Boolean(template?.[2]))
    }
    return missing(request, response)
  } catch (error) {
    if (error instanceof VaultValidationError) {
      return sendJson(response, 400, {
        code: error.code,
        ...(error.field && { field: error.field }),
        error: error.localized,
      })
    }
    const failure = vaultOperationError(error)
    if (failure) return sendJson(response, failure.status, { error: failure.code })
    throw error
  }
}

function missing(request: IncomingMessage, response: ServerResponse) {
  return sendLocalizedError(request, response, 404, '资源不存在')
}

async function entriesRoute(request: IncomingMessage, response: ServerResponse, entries: Gateway['vault']['entries'], id?: string) {
  if (!id && request.method === 'GET') return sendJson(response, 200, entries.list())
  if (!id && request.method === 'POST') return sendJson(response, 201, entries.create(await readVaultJson(request, vaultEntryCreateSchema)))
  if (id && request.method === 'PATCH') return sendJson(response, 200, entries.patch(id, await readVaultJson(request, vaultEntryPatchSchema)))
  if (id && request.method === 'DELETE') {
    entries.delete(id)
    return sendJson(response, 204)
  }
  return missing(request, response)
}

async function templatesRoute(request: IncomingMessage, response: ServerResponse, templates: Gateway['vault']['templates'], id?: string, grant = false) {
  if (grant && id && request.method === 'PATCH') {
    const { granted } = await readJson(request, vaultGrantSchema)
    return sendJson(response, 200, templates.grant(id, granted))
  }
  if (grant) return missing(request, response)
  if (!id && request.method === 'GET') return sendJson(response, 200, templates.list())
  if (!id && request.method === 'POST') return sendJson(response, 201, templates.create(await readJson(request, vaultTemplateCreateSchema)))
  if (id && request.method === 'PATCH') return sendJson(response, 200, templates.patch(id, await readJson(request, vaultTemplatePatchSchema)))
  if (id && request.method === 'DELETE') {
    templates.delete(id)
    return sendJson(response, 204)
  }
  return missing(request, response)
}
