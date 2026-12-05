import { z } from 'zod'

const identifier = z.string().uuid()
const label = z.string().trim().min(1).max(160).regex(/^[^\u0000-\u001f\u007f]+$/u)
const password = z.string().min(1).max(8192)
const secret = z.string().min(1).max(8192).regex(/^[\x21-\x7e]+$/u)
export const vaultTotpSeedSchema = z.string().max(1024).transform((value) => value.replace(/[\s-]/gu, ''))
  .pipe(z.string().max(256).regex(/^[A-Za-z2-7]+={0,6}$/u)).transform((value) => value.toUpperCase()).refine((value) => {
  const raw = value.replace(/=+$/u, '')
  const rest = (raw.length * 5) % 8
  return raw.length >= 2 && rest < 5 && (raw === value || value.length % 8 === 0)
    && ('ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(raw.at(-1)!) & ((1 << rest) - 1)) === 0
}).transform((value) => value.replace(/=+$/u, ''))

function webOrigin(value: string) {
  if (/[\s\\\u0000-\u001f\u007f]/u.test(value)) return
  try {
    const url = new URL(value)
    if (!/^https?:\/\//iu.test(value) || !/^https?:$/u.test(url.protocol) || url.username || url.password) return
    if (/^https?:\/\/[^/?#]*@/iu.test(value)) return
    const host = url.hostname.replace(/\.$/u, '')
    if (!host.startsWith('[') && (host.length > 253
      || !host.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu.test(part)))) return
    return url.origin
  } catch {
    return
  }
}

const siteOrigin = z.string().max(2048).transform((value) => webOrigin(value) ?? '').pipe(z.string().min(1))
const origin = z.string().max(300).refine((value) => {
  if (!/^https:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::[1-9][0-9]{0,4})?$/iu.test(value)) return false
  const normalized = webOrigin(value)
  return normalized !== undefined && [normalized, normalized + ':443'].includes(value.toLowerCase())
}).transform((value) => value.toLowerCase())

export const vaultEntryKindSchema = z.enum(['login', 'api_credential'])
const username = z.string().trim().min(1).max(320).regex(/^[^\u0000-\u001f\u007f]+$/u)
export const vaultEntryCreateSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('login'), label, siteOrigin: siteOrigin.optional(), username, password, totpSeed: vaultTotpSeedSchema.optional() }),
  z.strictObject({ kind: z.literal('api_credential'), label, secret }),
])
export const vaultEntryPatchSchema = z.strictObject({
  label: label.optional(), siteOrigin: siteOrigin.nullable().optional(), username: username.optional(),
  password: password.optional(), totpSeed: vaultTotpSeedSchema.nullable().optional(), secret: secret.optional(),
}).refine((patch) => Object.keys(patch).length > 0)
export const vaultEntrySchema = z.strictObject({
  id: identifier, kind: vaultEntryKindSchema, label, siteOrigin: siteOrigin.optional(), username: username.optional(),
  hasTotp: z.boolean(), version: z.number().int().positive(), updatedAtMs: z.number().int().nonnegative(),
})
export const vaultEntriesSchema = z.strictObject({ entries: z.array(vaultEntrySchema) })

const paramName = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u).refine((value) => value !== 'constructor' && value !== 'prototype')
export const vaultParamSpecSchema = z.strictObject({
  name: paramName, in: z.enum(['path', 'query', 'body']), type: z.enum(['string', 'number', 'boolean']),
  required: z.boolean(), maxLength: z.number().int().min(1).max(8192).optional(),
}).refine((spec) => (spec.type === 'string' || spec.maxLength === undefined) && (spec.in !== 'path' || spec.required))

export const vaultMethodSchema = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
export const vaultAuthPlacementSchema = z.enum(['bearer_header', 'custom_header'])
const authHeader = z.string().toLowerCase().regex(/^[a-z][a-z0-9-]{0,63}$/u)
  .refine((value) => !/^(?:proxy-|sec-|content-|access-control-|x-forwarded-)/u.test(value)
    && !/^(?:host|connection|upgrade|expect|transfer-encoding|accept|accept-encoding|te|trailer|forwarded|via|origin|referer|cookie|set-cookie)$/u.test(value))
const pathTemplate = z.string().max(512).refine((value) => value === '/' || (value.startsWith('/') && !value.includes('..')
  && value.slice(1).split('/').every((part) => (part !== '.' && /^[A-Za-z0-9._~-]+$/u.test(part))
    || (part.startsWith('{') && part.endsWith('}') && paramName.safeParse(part.slice(1, -1)).success))))
const reservedOutput = /token|secret|password|credential|authorization|cookie|headers?|redirect|location|error|api.?key|private.?key|session.?id|signature|^body$|^constructor$|^prototype$/iu
const outputField = z.string().max(256).refine((value) => {
  const parts = value.split('.')
  return parts.length <= 8 && parts.every((part) => /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u.test(part) && !reservedOutput.test(part))
})

const templateShape = z.strictObject({
  credentialId: identifier, name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u), label,
  description: z.string().trim().min(1).max(4096), origin, method: vaultMethodSchema, pathTemplate,
  authPlacement: vaultAuthPlacementSchema, authHeaderName: authHeader.optional(),
  paramSpecs: z.array(vaultParamSpecSchema).max(32), outputFields: z.array(outputField).min(1).max(32),
})

type TemplateInput = z.infer<typeof templateShape>

function validTemplate(value: TemplateInput) {
  const pathNames = value.pathTemplate.split('/').filter((part) => part.startsWith('{')).map((part) => part.slice(1, -1))
  const pathSpecs = value.paramSpecs.filter((spec) => spec.in === 'path')
  return (value.authPlacement === 'custom_header') === Boolean(value.authHeaderName)
    && new Set(value.outputFields).size === value.outputFields.length
    && new Set(value.paramSpecs.map(({ name }) => name)).size === value.paramSpecs.length
    && new Set(pathNames).size === pathSpecs.length && pathSpecs.every(({ name }) => pathNames.includes(name))
    && (value.method !== 'GET' || value.paramSpecs.every((spec) => spec.in !== 'body'))
}

export const vaultTemplateCreateSchema = templateShape.refine(validTemplate)
export const vaultTemplatePatchSchema = templateShape.partial().extend({ authHeaderName: authHeader.nullable().optional() })
  .refine((patch) => Object.keys(patch).length > 0)
export const vaultTemplateSchema = templateShape.extend({
  id: identifier, version: z.number().int().positive(), granted: z.boolean(), updatedAtMs: z.number().int().nonnegative(),
}).refine(validTemplate)
export const vaultGrantSchema = z.strictObject({ granted: z.boolean() })
export const vaultTemplatesSchema = z.strictObject({
  templates: z.array(vaultTemplateSchema), budget: z.strictObject({ bytes: z.number().int().nonnegative(), limit: z.number().int().positive() }),
})
export const vaultWorkbenchStatusSchema = z.strictObject({
  status: z.enum(['ready', 'locked', 'unconfigured']), currentKeyId: z.string().optional(), epoch: z.number().int().positive(),
  records: z.array(z.strictObject({
    recordId: z.string(), kind: z.string(), bindingHash: z.string().regex(/^[a-f0-9]{64}$/u),
    keyId: z.string(), version: z.number().int().positive(), updatedAtMs: z.number().int().nonnegative(),
  })),
})
export type VaultEntry = z.infer<typeof vaultEntrySchema>
export type VaultEntryCreate = z.infer<typeof vaultEntryCreateSchema>
export type VaultEntryPatch = z.infer<typeof vaultEntryPatchSchema>
export type VaultTemplate = z.infer<typeof vaultTemplateSchema>
export type VaultTemplateCreate = z.infer<typeof vaultTemplateCreateSchema>
export type VaultTemplatePatch = z.infer<typeof vaultTemplatePatchSchema>
