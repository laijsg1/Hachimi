import type { VaultTemplate } from '@hachimi/protocol'
import { z } from 'zod'
import type { OutboundHttp } from '../security/outbound-http.ts'
import { BrokerError } from './broker-http.ts'
import type { RegisteredTool } from './broker-tools.ts'
import type { BeforeConnectorSend } from './mcp-remote.ts'
import { formatHttpError } from './upstream-error.ts'

export function vaultToolName(template: VaultTemplate) {
  return 'vault_op_' + template.name
}

function parameterLimit(spec: VaultTemplate['paramSpecs'][number]) {
  return Math.min(spec.maxLength ?? 1024, spec.in === 'path' ? 256 : 8192)
}

export function vaultTool(template: VaultTemplate): RegisteredTool {
  return {
    name: vaultToolName(template), description: template.description, action: template.label,
    access: template.method === 'GET' ? 'read' : 'vault', transport: 'json',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: Object.fromEntries(template.paramSpecs.map((spec) => [spec.name,
        spec.type === 'string' ? { type: spec.type, maxLength: parameterLimit(spec) } : { type: spec.type }])),
      required: template.paramSpecs.filter(({ required }) => required).map(({ name }) => name),
    },
  }
}

function segment(value: string | number | boolean) {
  const text = String(value)
  if (!text || text === '.' || text.includes('..') || /[/\\%?#\s\p{Cc}]/u.test(text) || Buffer.byteLength(text) > 256) {
    throw new BrokerError(400, 'vault_path_parameter_invalid')
  }
  try {
    return encodeURIComponent(text)
  } catch {
    throw new BrokerError(400, 'vault_path_parameter_invalid')
  }
}

export function prepareVaultRequest(template: VaultTemplate, args: unknown, outbound: OutboundHttp) {
  const shape = Object.fromEntries(template.paramSpecs.map((spec) => {
    const schema = spec.type === 'string' ? z.string().max(parameterLimit(spec)) : spec.type === 'number' ? z.number() : z.boolean()
    return [spec.name, spec.required ? schema : schema.optional()]
  }))
  const parsed = z.strictObject(shape).safeParse(args)
  if (!parsed.success) throw new BrokerError(400, 'broker_params_invalid')
  const parameters = parsed.data
  const path = template.pathTemplate.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/gu, (_, name: string) => segment(parameters[name]!))
  const url = new URL(template.origin + path)
  if (url.origin !== new URL(template.origin).origin || url.pathname !== path) throw new BrokerError(400, 'vault_path_parameter_invalid')
  const body = Object.create(null) as Record<string, string | number | boolean>
  for (const spec of template.paramSpecs) {
    const value = parameters[spec.name]
    if (value === undefined) continue
    if (spec.in === 'query') url.searchParams.set(spec.name, String(value))
    if (spec.in === 'body') body[spec.name] = value
  }
  if (url.href.length > 8192) throw new BrokerError(400, 'broker_params_invalid')
  const data = Object.keys(body).length ? JSON.stringify(body) : undefined
  return {
    destination: template.origin,
    request: template.method + ' ' + path,
    outputFields: template.outputFields,
    async execute(signal: AbortSignal, beforeSend: BeforeConnectorSend) {
      const response = await outbound(url.href, { signal, method: template.method, body: data,
        headers: { accept: 'application/json', ...(data === undefined ? {} : { 'content-type': 'application/json' }) },
        beforeSend: () => beforeSend(true),
      })
      if (response.status < 200 || response.status >= 300) return { ok: false, error: formatHttpError(response.status, response.body) }
      try {
        const data: unknown = response.body.length ? JSON.parse(response.body.toString('utf8')) : {}
        return { ok: true, data }
      } catch {
        return { ok: false }
      }
    },
  }
}

export type VaultRequest = ReturnType<typeof prepareVaultRequest>
