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

function tokenizeCli(text: string) {
  const tokens: string[] = []
  let current = ''
  let hasToken = false
  let quote: '"' | "'" | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (quote === "'") {
      if (ch === "'") quote = null
      else current += ch
      continue
    }
    if (ch === '\\' && (text[i + 1] === '\n' || (text[i + 1] === '\r' && text[i + 2] === '\n'))) {
      i += text[i + 1] === '\r' ? 2 : 1
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = null
      else if (ch === '\\' && ['"', '\\', '$', '`'].includes(text[i + 1] ?? '')) {
        current += text[++i]!
      } else current += ch
      continue
    }
    if (/\s/u.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    hasToken = true
    if (ch === "'" || ch === '"') quote = ch
    else if (ch === '\\') {
      if (i + 1 >= text.length) throw new BrokerError(400, 'apps_mcp_draft_invalid')
      current += text[++i]!
    } else current += ch
  }
  if (quote !== null) throw new BrokerError(400, 'apps_mcp_draft_invalid')
  if (hasToken) tokens.push(current)
  return tokens
}

function buildMcpDraft(endpoint: string, label: string, headers: readonly [string, string][]) {
  if (headers.length > 1) throw new BrokerError(400, 'apps_mcp_credential_invalid')
  const pair = headers[0]
  const checked = pair && appCredentialSchema.safeParse({ header: pair[0], value: pair[1] })
  if (checked && !checked.success) throw new BrokerError(400, 'apps_mcp_credential_invalid')
  const credential = checked?.success ? validateMcpCredential(checked.data) : undefined
  const draft = mcpDraftInputSchema.safeParse({ endpoint, label, credential })
  if (!draft.success) throw new BrokerError(400, 'apps_mcp_draft_invalid')
  return { ...draft.data, enabled: false as const }
}

function parseCliMcpAdd(args: readonly string[]) {
  const headers: [string, string][] = []
  const positional: string[] = []
  let endOfOptions = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (!endOfOptions && arg === '--') {
      endOfOptions = true
      continue
    }
    if (!endOfOptions && arg.startsWith('-')) {
      const eq = arg.indexOf('=')
      const flag = eq >= 0 ? arg.slice(0, eq) : arg
      const takeValue = (errorCode: string) => {
        const value = eq >= 0 ? arg.slice(eq + 1) : args[++i]
        if (value === undefined || !value.length) throw new BrokerError(400, errorCode)
        return value
      }
      if (/^(?:-e|--env(?:file)?|--command|--args|--cwd)$/iu.test(flag)) throw new BrokerError(400, 'apps_mcp_remote_only')
      if (flag === '-t' || flag === '--transport') {
        const transport = takeValue('apps_mcp_draft_invalid')
        if (!/^(?:http|streamable-http|sse)$/iu.test(transport)) throw new BrokerError(400, 'apps_mcp_remote_only')
      } else if (flag === '-s' || flag === '--scope') {
        takeValue('apps_mcp_draft_invalid')
      } else if (flag === '-H' || flag === '--header') {
        const rawHeader = takeValue('apps_mcp_credential_invalid')
        const colon = rawHeader.indexOf(':')
        if (colon <= 0) throw new BrokerError(400, 'apps_mcp_credential_invalid')
        headers.push([rawHeader.slice(0, colon).trim(), rawHeader.slice(colon + 1).trim()])
      } else {
        throw new BrokerError(400, 'apps_mcp_draft_invalid')
      }
      continue
    }
    if (/^(?:npx|uvx|stdio)$/iu.test(arg) || localConfig.test(arg)) throw new BrokerError(400, 'apps_mcp_remote_only')
    positional.push(arg)
  }
  if (positional.length === 0 || positional.length > 2) throw new BrokerError(400, 'apps_mcp_draft_invalid')
  const endpoint = remoteEndpoint(positional.length === 2 ? positional[1]! : positional[0]!)
  const label = positional.length === 2 ? positional[0]! : new URL(endpoint).hostname
  return buildMcpDraft(endpoint, label, headers)
}

export function parseMcpDraft(text: string) {
  text = text.trim()
  if (hostVariable.test(text)) throw new BrokerError(400, 'apps_mcp_remote_only')
  if (!text.startsWith('{')) {
    if (/^(?:npx|uvx|stdio)(?:\s|:|$)/iu.test(text)) throw new BrokerError(400, 'apps_mcp_remote_only')
    const tokens = tokenizeCli(text)
    if (tokens.length >= 3 && /^(?:gemini|agy|claude)$/iu.test(tokens[0]!) && tokens[1]!.toLowerCase() === 'mcp' && tokens[2]!.toLowerCase() === 'add') {
      return parseCliMcpAdd(tokens.slice(3))
    }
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
  return buildMcpDraft(endpoint, entry?.[0] ?? new URL(endpoint).hostname, headers)
}
