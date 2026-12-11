import { appHttpsUrlSchema, appToolkitSchema, appToolNameSchema } from '@hachimi/protocol'
import { z } from 'zod'
import { composioBrokerTransport } from '../security/composio-broker-transport.ts'
import type { OutboundHttp, OutboundRequest } from '../security/outbound-http.ts'
import { BrokerError } from './broker-http.ts'
import { brokerToolAnnotations } from './broker-tools.ts'
import type { BeforeConnectorSend } from './mcp-remote.ts'
import { extractErrorMessage, formatHttpError } from './upstream-error.ts'

const installation = z.object({ installationId: z.uuid(), token: z.string().regex(/^[a-f0-9]{64}$/u) })
const link = z.object({ accountId: appToolNameSchema.optional(), redirectUrl: appHttpsUrlSchema })
const toolkits = z.object({ toolkits: z.array(z.object({
  slug: appToolkitSchema, name: z.string(), description: z.string().optional(),
  logo: z.string().nullish(), managedAuth: z.boolean().optional(),
})).max(100) })
const accounts = z.object({ accounts: z.array(z.object({
  id: appToolNameSchema, toolkit: appToolkitSchema, status: z.string(), isDisabled: z.boolean(), alias: z.string().nullish(),
})) })
const tools = z.object({ tools: z.array(z.object({
  slug: appToolNameSchema, description: z.string(), inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: z.unknown(), version: z.string().max(128), annotations: brokerToolAnnotations.optional(),
})) })
const preflightResponse = z.object({ tool: z.object({
  slug: appToolNameSchema, version: z.string().max(128),
  inputSchema: z.record(z.string(), z.unknown()), outputSchema: z.unknown(),
  annotations: brokerToolAnnotations.optional(),
}) })
const execution = z.object({ successful: z.literal(true), data: z.unknown() })

function sanitizeClientDetail(value: string) {
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f\u2028\u2029\u202A-\u202E\u2066-\u2069\u200E\u200F]+/gu, ' ')
    .trim()
  if (!cleaned) return ''
  const points = [...cleaned]
  return points.length <= 512 ? cleaned : points.slice(0, 509).join('') + '...'
}

function formatBrokerErrorResponse(status: number, body: Buffer) {
  let errorCode: string | undefined
  let detail: string | undefined
  try {
    const parsed: unknown = JSON.parse(body.toString('utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      if (typeof record.error === 'string' && record.error.trim()) errorCode = record.error.trim()
      if (typeof record.detail === 'string' && record.detail.trim()) detail = sanitizeClientDetail(record.detail)
      else if (errorCode) {
        const extracted = extractErrorMessage(record)
        if (extracted && extracted !== errorCode) detail = sanitizeClientDetail(extracted)
      }
    }
  } catch { /* Preserve the existing error text for non-JSON responses. */ }
  const errorText = errorCode && detail
    ? `HTTP ${status}: ${errorCode}: ${detail}`
    : formatHttpError(status, body)
  return { errorCode, detail, errorText }
}

function failed() { return new BrokerError(502, 'apps_composio_broker_failed') }

export function createComposioBrokerClient(base: string, outbound?: OutboundHttp, registrationToken?: string) {
  const { issuer, send } = composioBrokerTransport(base, outbound)

  async function request(path: string, options: OutboundRequest) {
    try {
      return await send('/v1/' + path, {
        ...options, headers: { accept: 'application/json', ...(options.body && { 'content-type': 'application/json' }), ...options.headers },
      })
    } catch {
      throw failed()
    }
  }

  async function json<T>(schema: z.ZodType<T>, path: string, options: OutboundRequest = {}) {
    const result = await request(path, options)
    if (result.status === 401 && options.beforeSend) throw new BrokerError(502, 'apps_composio_installation_rejected')
    if (result.status < 200 || result.status >= 300) throw failed()
    try {
      return schema.parse(JSON.parse(result.body.toString('utf8')))
    } catch {
      throw failed()
    }
  }

  return {
    issuer,
    register: () => json(installation, 'installations', { method: 'POST',
      headers: registrationToken ? { 'x-broker-registration-token': registrationToken } : undefined }),
    async catalog(q: string, beforeSend: OutboundRequest['beforeSend']) {
      const { toolkits: items } = await json(toolkits, 'toolkits?' + new URLSearchParams({ q, limit: '100' }), { beforeSend })
      return items
    },
    async accounts(beforeSend: OutboundRequest['beforeSend']) {
      return (await json(accounts, 'accounts', { beforeSend })).accounts
    },
    async connect(toolkit: string, callbackUrl: string, alias: string, beforeSend: OutboundRequest['beforeSend']) {
      const result = await json(link, 'accounts/connect', { method: 'POST', beforeSend, body: JSON.stringify({ toolkit, callbackUrl, alias }) })
      const url = new URL(result.redirectUrl)
      if (url.username || url.password || url.port || !(url.hostname === 'composio.dev' || url.hostname.endsWith('.composio.dev'))) throw failed()
      return { authorizeUrl: url.href, connectedAccountId: result.accountId, authConfigId: undefined }
    },
    async disconnect(id: string, beforeSend: OutboundRequest['beforeSend']) {
      const response = await request('accounts/' + id, { method: 'DELETE', beforeSend })
      if (response.status === 401) throw new BrokerError(502, 'apps_composio_installation_rejected')
      if (response.status !== 204 && response.status !== 404) throw failed()
    },
    async tools(id: string, beforeSend: OutboundRequest['beforeSend']) {
      const { tools: items } = await json(tools, 'accounts/' + id + '/tools', { beforeSend })
      return items.map(({ slug, ...tool }) => ({ ...tool, name: slug }))
    },
    async preflight(name: string, id: string, signal: AbortSignal, beforeSend: BeforeConnectorSend) {
      const preflightSignal = AbortSignal.any([signal, AbortSignal.timeout(5_000)])
      const response = await request('tools/preflight', {
        method: 'POST', signal: preflightSignal, beforeSend: () => beforeSend(false),
        body: JSON.stringify({ connectedAccountId: id, toolSlug: name }),
      })
      if (response.status === 401) throw new BrokerError(502, 'apps_composio_installation_rejected')
      if (response.status < 200 || response.status >= 300) {
        const { errorCode, errorText } = formatBrokerErrorResponse(response.status, response.body)
        if (response.status === 404 && errorCode === 'not_found') {
          return { ok: true as const, unsupported: true as const }
        }
        const preflightRejection = response.status === 404 && errorCode === 'tool_not_found'
          ? 'tool_not_found' as const
          : response.status === 404 && errorCode === 'account_not_found'
            ? 'account_not_found' as const
            : response.status === 409 && errorCode === 'account_not_active'
              ? 'account_not_active' as const
              : undefined
        return { ok: false as const, error: errorText, errorCode, preflightRejection }
      }
      try {
        const parsed = preflightResponse.parse(JSON.parse(response.body.toString('utf8')))
        const { slug, ...rest } = parsed.tool
        return { ok: true as const, unsupported: false as const, tool: { ...rest, name: slug } }
      } catch {
        throw failed()
      }
    },
    async execute(name: string, id: string, version: string, args: unknown, signal: AbortSignal, beforeSend: BeforeConnectorSend) {
      const response = await request('tools/execute', {
        method: 'POST', signal, beforeSend: () => beforeSend(true),
        body: JSON.stringify({ connectedAccountId: id, toolSlug: name, version, arguments: args }),
      })
      if (response.status < 200 || response.status >= 300) {
        const { errorCode, errorText } = formatBrokerErrorResponse(response.status, response.body)
        const preflightRejection = response.status === 409 && errorCode === 'tool_version_changed'
          ? 'tool_version_changed' as const
          : response.status === 404 && errorCode === 'tool_not_found'
            ? 'tool_not_found' as const
            : undefined
        return { ok: false, error: errorText, errorCode, preflightRejection }
      }
      try {
        const parsed: unknown = JSON.parse(response.body.toString('utf8'))
        const result = execution.safeParse(parsed)
        if (result.success) return { ok: true, data: result.data.data }
        const message = sanitizeClientDetail(extractErrorMessage(parsed))
        if (parsed && typeof parsed === 'object' && 'successful' in parsed && parsed.successful === false) {
          return {
            ok: false,
            errorCode: 'composio_tool_failed',
            error: message ? `HTTP 422: composio_tool_failed: ${message}` : 'HTTP 422: composio_tool_failed',
          }
        }
        return { ok: false, error: message ? `HTTP ${response.status}: ${message}` : `HTTP ${response.status}` }
      } catch {
        return { ok: false, error: `HTTP ${response.status}: invalid_json_response` }
      }
    },
  }
}

export type ComposioBrokerClient = ReturnType<typeof createComposioBrokerClient>
