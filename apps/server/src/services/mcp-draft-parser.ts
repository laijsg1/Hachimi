import { appCredentialSchema, mcpDraftInputSchema } from '@hachimi/protocol'
import type { McpDraftInput } from '@hachimi/protocol'
import { z } from 'zod'
import { outboundUrl } from '../security/outbound-http.ts'
import { BrokerError } from './broker-http.ts'

const localConfig = /^(?:command|args|stdio|env|envFile|cwd|npx|uvx)$/iu
const hostVariable = /\$\{|\$env\.|%[A-Za-z_][\w]*%/u
const snippet = z.strictObject({
  url: z.string(), headers: z.record(z.string(), z.string()).optional(),
  type: z.enum(['http', 'streamable-http', 'sse']).optional(),
})
const group = z.strictObject({ mcpServers: z.record(z.string(), snippet) })

export function remoteEndpoint(input: string) {
  try {
    const url = outboundUrl(input)
    if (url.search || hostVariable.test(input) || /\$%7b/iu.test(input) || url.href.length > 2048) throw new Error()
    return url.href
  } catch {
    throw new BrokerError(400, 'apps_mcp_https_endpoint_required')
  }
}

export function validateMcpCredential(input: NonNullable<McpDraftInput['credential']>) {
  const header = input.header.toLowerCase()
  if (/^(?:host|connection|proxy-.*|upgrade|expect|transfer-encoding|content-.*|accept.*|mcp-.*|origin|range)$/u.test(header)
    || hostVariable.test(input.value) || localConfig.test(header)) throw new BrokerError(400, 'apps_mcp_credential_invalid')
  let value = input.value
  if (header === 'authorization') {
    if (!/^Bearer [\x21-\x7e]+$/iu.test(value)) throw new BrokerError(400, 'apps_mcp_credential_invalid')
    value = 'Bearer ' + value.slice(7)
  }
  return { header, value }
}

export function parseMcpDraft(text: string) {
  text = text.trim()
  if (hostVariable.test(text)) throw new BrokerError(400, 'apps_mcp_remote_only')
  if (!text.startsWith('{')) {
    if (/^(?:npx|uvx|stdio)(?:\s|:|$)/iu.test(text)) throw new BrokerError(400, 'apps_mcp_remote_only')
    const endpoint = remoteEndpoint(text)
    return { label: new URL(endpoint).hostname, endpoint, enabled: false } satisfies Partial<McpDraftInput> & { enabled: false }
  }
  let input: unknown
  try {
    input = JSON.parse(text, (key, value: unknown) => {
      if (localConfig.test(key) || (typeof value === 'string' && hostVariable.test(value))) throw new Error()
      return value
    })
  } catch {
    throw new BrokerError(400, 'apps_mcp_remote_only')
  }
  const wrapper = group.safeParse(input)
  const entries = wrapper.success ? Object.entries(wrapper.data.mcpServers) : []
  const parsed = snippet.safeParse(input)
  const entry = entries.length === 1 ? entries[0] : undefined
  const config = entry?.[1] ?? (parsed.success ? parsed.data : undefined)
  if (!config) throw new BrokerError(400, 'apps_mcp_remote_only')
  const endpoint = remoteEndpoint(config.url)
  const headers = Object.entries(config.headers ?? {})
  if (headers.length > 1) throw new BrokerError(400, 'apps_mcp_credential_invalid')
  const pair = headers[0]
  const checked = pair && appCredentialSchema.safeParse({ header: pair[0], value: pair[1] })
  if (checked && !checked.success) throw new BrokerError(400, 'apps_mcp_credential_invalid')
  const credential = checked?.success ? validateMcpCredential(checked.data) : undefined
  const draft = mcpDraftInputSchema.safeParse({ endpoint, label: entry?.[0] ?? new URL(endpoint).hostname, credential })
  if (!draft.success) throw new BrokerError(400, 'apps_mcp_draft_invalid')
  return { ...draft.data, enabled: false as const }
}
