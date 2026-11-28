import type { AmbientGrant, AmbientSource } from '../db/ambient.ts'
import { selectedSource, sameAmbientSource } from '../db/ambient.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { createAmbientProjection } from './broker-projection.ts'
import { BrokerError } from './broker-http.ts'
import { withRedactor } from './connector-redaction.ts'
import type { StoredTool } from './connector-tools.ts'
import type { AmbientReader } from './ambient-ingest.ts'
import { ambientAdapter, documentPlainText, sentScope, starredSentHint, starredSentScope } from './ambient-sources.ts'

type Account = { id: string; toolkit: string; label: string; connectedAccountId: string; tools: StoredTool[] }
type Execute = (name: string, version: string, args: unknown, signal: AbortSignal, fence: () => void) =>
  Promise<{ ok: boolean; data?: unknown }>

export function bindAmbientComposio(account: Account, execute: Execute) {
  const adapter = ambientAdapter(account.toolkit)
  if (!adapter) return
  function pinned(name: string | undefined) {
    const tool = account.tools.find((tool) => tool.name === name)
    if (tool?.classifiedAccess === 'read' && tool.access === 'read' && tool.version && /^\d{8}_\d{2}$/u.test(tool.version)) {
      return { ...tool, version: tool.version, identity: tool.version + ':' + tool.definitionHash }
    }
  }
  const tool = pinned(adapter.tool)
  const document = pinned(adapter.documentTool)
  const documentArg = document && ['document_id', 'documentId', 'id'].find((key) => Object.hasOwn(document.inputSchema.properties ?? {}, key))
  if (!tool || (adapter.documentTool && !documentArg)) return
  const toolVersion = tool.identity
  const source: AmbientSource = {
    connectorKind: 'composio', accountId: account.id, connectedAccountId: account.connectedAccountId,
    label: account.label, tools: { [tool.name]: toolVersion, ...(document && { [document.name]: document.identity }) },
    scope: adapter.scope, scopeHint: adapter.hint,
    narrower: adapter.scope === sentScope ? { scope: starredSentScope, hint: starredSentHint } : undefined,
  }
  const binding = { accountId: account.id, toolName: tool.name, toolVersion, purpose: 'ambient_read' } as const
  return { source, adapter, binding, execute, providerVersion: tool.version, document, documentArg }
}

type Binding = NonNullable<ReturnType<typeof bindAmbientComposio>>

export function ambientConnectorPort(vault: VaultStore, list: () => Binding[], denied: () => void, credentials?: readonly string[]) {
  const projection = createAmbientProjection()
  function match(grant: AmbientGrant) {
    return list().find(({ source }) => sameAmbientSource(grant, selectedSource(grant, source)))
  }

  const read: AmbientReader = async (grant, tool, window, signal, fence) => {
    const current = match(grant)
    if (!grant.enabled || !current || !Object.hasOwn(grant.tools, tool) || tool !== current.binding.toolName) {
      denied()
      throw new BrokerError(403, 'ambient_tool_denied')
    }
    const { adapter, binding, execute, providerVersion, document, documentArg } = current
    fence()
    const response = await execute(tool, providerVersion, adapter.args(window, grant.scope), signal, fence)
    fence()
    if (!response.ok) throw new BrokerError(502, 'ambient_read_failed')
    const { rows, next } = adapter.parse(response.data, grant.scope)
    const ready = document && documentArg ? await readDocuments(rows, document, documentArg, execute, signal, fence) : rows
    fence()
    return withRedactor(vault, (redact) => {
      projection.register(binding, adapter.fields)
      try {
        if (next && redact(next) !== next) throw new BrokerError(502, 'ambient_cursor_denied')
        return { rows: projection.project(binding, ready, redact), next, timestamp: adapter.timestamp }
      } finally {
        projection.remove(binding)
      }
    }, { credentials })
  }
  return { read, match }
}

async function readDocuments(rows: unknown[], tool: NonNullable<Binding['document']>, arg: string,
  execute: Execute, signal: AbortSignal, fence: () => void,
) {
  const documents = []
  for (const row of rows) {
    if (!row || typeof row !== 'object' || !Object.hasOwn(row, 'id')) continue
    const id: unknown = Reflect.get(row, 'id')
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(id)) continue
    fence()
    const result = await execute(tool.name, tool.version, { [arg]: id }, signal, fence)
    if (!result.ok) throw new BrokerError(502, 'ambient_read_failed')
    documents.push({ ...row, bodyText: documentPlainText(result.data) })
  }
  return documents
}
