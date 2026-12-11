import { z } from 'zod'
import type { OutboundHttp, OutboundRequest } from '../security/outbound-http.ts'
import { outboundUrl } from '../security/outbound-http.ts'
import { brokerToolAnnotations } from './broker-tools.ts'
import { BrokerError } from './broker-http.ts'
import type { BeforeConnectorSend } from './mcp-remote.ts'
import { extractErrorDetail, extractErrorMessage, formatHttpError } from './upstream-error.ts'

function sanitizeDetail(value: string) {
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f\u2028\u2029\u202A-\u202E\u2066-\u2069\u200E\u200F]+/gu, ' ')
    .trim()
  if (!cleaned) return ''
  const points = [...cleaned]
  return points.length <= 512 ? cleaned : points.slice(0, 509).join('') + '...'
}

export const firstToolkit = 'github'
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u)
const toolkitName = z.object({ slug: z.string() })
const authDetails = z.object({ id: identifier, auth_scheme: z.string() })
const authConfig = authDetails.extend({ toolkit: toolkitName, status: z.literal('ENABLED') })
const createdAuthConfig = z.object({ toolkit: toolkitName, auth_config: authDetails })
export const connectedAccount = z.object({ id: identifier, status: z.literal('ACTIVE'), user_id: z.string(), toolkit: toolkitName,
  auth_config: z.object({ id: identifier }) })
const connectLink = z.object({ redirect_url: z.string(), connected_account_id: identifier })
const shape = z.record(z.string(), z.unknown())
const catalogTool = brokerToolAnnotations.extend({
  annotations: brokerToolAnnotations.optional(), tags: z.array(z.string()).optional(),
  slug: z.string(), toolkit: toolkitName, description: z.string().nullish(), input_parameters: shape, output_parameters: shape.nullish(),
  version: z.string().regex(/^(?:latest|\d{8}_\d{2})$/u).optional(),
})
const page = z.object({ items: z.array(z.unknown()), next_cursor: z.string().max(1024).nullish() })
const output = z.object({ successful: z.literal(true), error: z.union([z.null(), z.literal('')]).optional(), data: z.unknown() })

function failed() { return new BrokerError(502, 'apps_composio_upstream_failed') }

function toolSchema(source: Record<string, unknown>) {
  if (source.type === 'object' && source.properties) return source
  const required = Object.entries(source).flatMap(([name, metadata]) =>
    z.object({ required: z.literal(true) }).safeParse(metadata).success ? [name] : [])
  return { type: 'object', properties: source, ...(required.length && { required }) }
}

export function createComposioClient(outbound: OutboundHttp, base = 'https://backend.composio.dev') {
  const issuer = outboundUrl(base).origin
  if (outboundUrl(base).href !== issuer + '/') throw new Error('composio_origin_invalid')

  async function request(path: string, options: OutboundRequest) {
    try {
      return await outbound(issuer + '/api/' + path, {
        ...options, headers: { accept: 'application/json', ...(options.body && { 'content-type': 'application/json' }) },
      })
    } catch { throw failed() }
  }

  async function json(path: string, options: OutboundRequest) {
    const result = await request(path, options)
    if (result.status < 200 || result.status >= 300) throw failed()
    try { return JSON.parse(result.body.toString('utf8')) as unknown } catch { throw failed() }
  }

  function checked<T>(schema: z.ZodType<T>, value: unknown) {
    const parsed = schema.safeParse(value)
    if (!parsed.success) throw failed()
    return parsed.data
  }

  return {
    issuer,
    async connect(toolkit: string, userId: string, callback: string, beforeSend: OutboundRequest['beforeSend']) {
      const items = checked(page, await json('v3/auth_configs?' + new URLSearchParams({ toolkit_slug: toolkit, limit: '200' }), { beforeSend })).items
      const existing = items.map((item) => authConfig.safeParse(item)).find((entry) => entry.success && entry.data.toolkit.slug === toolkit
        && /^(?:OAUTH1|OAUTH2|DCR_OAUTH)$/u.test(entry.data.auth_scheme))?.data
      const created = !existing && checked(createdAuthConfig, await json('v3/auth_configs', { method: 'POST', beforeSend,
          body: JSON.stringify({ toolkit: { slug: toolkit }, auth_config: { type: 'use_composio_managed_auth' } }),
      }))
      const config = existing ?? (created && { ...created.auth_config, toolkit: created.toolkit })
      if (!config || config.toolkit.slug !== toolkit || !/^(?:OAUTH1|OAUTH2|DCR_OAUTH)$/u.test(config.auth_scheme)) throw failed()
      const link = checked(connectLink, await json('v3/connected_accounts/link', {
        method: 'POST', beforeSend, body: JSON.stringify({ auth_config_id: config.id, user_id: userId, callback_url: callback }),
      }))
      let url: URL
      try { url = outboundUrl(link.redirect_url) } catch { throw failed() }
      if (url.href.length > 4096) throw failed()
      return { authorizeUrl: url.href, connectedAccountId: link.connected_account_id, authConfigId: config.id }
    },
    async confirm(id: string, beforeSend: OutboundRequest['beforeSend']) {
      return checked(connectedAccount, await json('v3/connected_accounts/' + id, { beforeSend }))
    },
    async disconnect(id: string, beforeSend: OutboundRequest['beforeSend']) {
      const response = await request('v3/connected_accounts/' + id, { method: 'DELETE', beforeSend })
      if ((response.status < 200 || response.status >= 300) && response.status !== 404) throw failed()
    },
    async tools(toolkit: string, beforeSend: OutboundRequest['beforeSend']) {
      const tools: unknown[] = []
      const seen = new Set<string>()
      const query = new URLSearchParams({ toolkit_slug: toolkit, toolkit_versions: 'latest', limit: '100' })
      do {
        const result = checked(page, await json('v3.1/tools?' + query, { beforeSend }))
        for (const item of result.items) {
          const parsed = catalogTool.safeParse(item)
          if (!parsed.success) continue
          const tool = parsed.data
          if (tool.toolkit.slug !== toolkit) continue
          const readOnlyHint = tool.annotations?.readOnlyHint ?? tool.readOnlyHint ?? (tool.tags?.includes('readOnlyHint') || undefined)
          const destructiveHint = tool.annotations?.destructiveHint ?? tool.destructiveHint ?? (tool.tags?.includes('destructiveHint') || undefined)
          tools.push({ name: tool.slug, description: tool.description ?? tool.slug, inputSchema: toolSchema(tool.input_parameters),
            outputSchema: toolSchema(tool.output_parameters ?? {}), ...((readOnlyHint !== undefined || destructiveHint !== undefined) && { annotations: {
              ...(readOnlyHint !== undefined && { readOnlyHint }), ...(destructiveHint !== undefined && { destructiveHint }),
            } }),
            version: tool.version ?? 'latest' })
        }
        if (!result.next_cursor) break
        if (seen.has(result.next_cursor) || seen.size >= 20 || tools.length >= 2000) throw failed()
        seen.add(result.next_cursor)
        query.set('cursor', result.next_cursor)
      } while (true)
      return tools
    },
    async preflight(name: string, toolkit: string, signal: AbortSignal, beforeSend: BeforeConnectorSend) {
      const checkedName = identifier.parse(name)
      const preflightSignal = AbortSignal.any([signal, AbortSignal.timeout(5_000)])
      const query = new URLSearchParams({ toolkit_versions: 'latest' })
      const response = await request('v3.1/tools/' + checkedName + '?' + query, {
        signal: preflightSignal, beforeSend: () => beforeSend(false),
      })
      if (response.status === 404) {
        let errorCode: string | undefined
        let detailText = ''
        try {
          const parsed = JSON.parse(response.body.toString('utf8')) as unknown
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const record = parsed as Record<string, unknown>
            if (typeof record.error === 'string') errorCode = record.error
            else if (record.error && typeof record.error === 'object') {
              const errObj = record.error as Record<string, unknown>
              if (typeof errObj.slug === 'string') errorCode = errObj.slug
              else if (typeof errObj.code === 'string') errorCode = errObj.code
            }
          }
          detailText = sanitizeDetail(extractErrorDetail(response.body))
        } catch { /* Empty or non-JSON 404 falls back safely. */ }
        if (errorCode === 'not_found' || (!errorCode && !detailText)) {
          return { ok: true as const, unsupported: true as const }
        }
        const indicatesMissingTool = errorCode === 'tool_not_found'
          || /(?:tool[_\s-]*not[_\s-]*found|unknown[_\s-]*tool|not\s+found.*tool|tool.*not\s+found)/iu.test(
            `${errorCode ?? ''} ${detailText}`,
          )
        if (indicatesMissingTool) {
          return { ok: false as const, error: 'HTTP 404: tool_not_found', preflightRejection: 'tool_not_found' as const }
        }
        return { ok: true as const, unsupported: true as const }
      }
      if (response.status < 200 || response.status >= 300) {
        return { ok: false as const, error: formatHttpError(response.status, response.body) }
      }
      let raw: unknown
      try { raw = JSON.parse(response.body.toString('utf8')) as unknown } catch { throw failed() }
      const parsed = catalogTool.safeParse(raw)
      if (!parsed.success || parsed.data.slug !== checkedName || parsed.data.toolkit.slug !== toolkit) {
        return { ok: false as const, error: 'HTTP 404: tool_not_found', preflightRejection: 'tool_not_found' as const }
      }
      const tool = parsed.data
      const readOnlyHint = tool.annotations?.readOnlyHint ?? tool.readOnlyHint ?? (tool.tags?.includes('readOnlyHint') || undefined)
      const destructiveHint = tool.annotations?.destructiveHint ?? tool.destructiveHint ?? (tool.tags?.includes('destructiveHint') || undefined)
      return {
        ok: true as const,
        unsupported: false as const,
        tool: {
          name: tool.slug,
          inputSchema: toolSchema(tool.input_parameters),
          outputSchema: toolSchema(tool.output_parameters ?? {}),
          version: tool.version ?? 'latest',
          ...((readOnlyHint !== undefined || destructiveHint !== undefined) && {
            annotations: {
              ...(readOnlyHint !== undefined && { readOnlyHint }),
              ...(destructiveHint !== undefined && { destructiveHint }),
            },
          }),
        },
      }
    },
    async execute(name: string, account: string, userId: string, version: string, args: unknown, signal: AbortSignal, beforeSend: BeforeConnectorSend) {
      const response = await request('v3.1/tools/execute/' + name, {
        method: 'POST', signal, beforeSend: () => beforeSend(true),
        body: JSON.stringify({ connected_account_id: account, user_id: userId, arguments: args, version }),
      })
      if (response.status < 200 || response.status >= 300) {
        let errorCode: string | undefined
        let parsed: unknown
        try {
          parsed = JSON.parse(response.body.toString('utf8')) as unknown
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const record = parsed as Record<string, unknown>
            if (typeof record.error === 'string') errorCode = record.error
            else if (record.error && typeof record.error === 'object' && 'slug' in record.error && typeof record.error.slug === 'string') {
              errorCode = record.error.slug
            }
          }
        } catch { /* Non-JSON upstream error body. */ }
        if (response.status === 409 && errorCode === 'tool_version_changed') {
          return { ok: false, error: 'HTTP 409: tool_version_changed', errorCode, preflightRejection: 'tool_version_changed' as const }
        }
        if (response.status === 404 && errorCode === 'tool_not_found') {
          return { ok: false, error: 'HTTP 404: tool_not_found', errorCode, preflightRejection: 'tool_not_found' as const }
        }
        if (response.status === 400 || response.status === 403 || response.status === 404 || response.status === 422) {
          const detail = sanitizeDetail(extractErrorDetail(response.body))
          return {
            ok: false,
            errorCode: 'composio_tool_failed',
            error: detail ? `HTTP 422: composio_tool_failed: ${detail}` : 'HTTP 422: composio_tool_failed',
          }
        }
        return { ok: false, error: formatHttpError(response.status, response.body), errorCode }
      }
      try {
        const parsed: unknown = JSON.parse(response.body.toString('utf8'))
        const result = output.safeParse(parsed)
        if (result.success) return { ok: true, data: result.data.data }
        const message = sanitizeDetail(extractErrorMessage(parsed))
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
