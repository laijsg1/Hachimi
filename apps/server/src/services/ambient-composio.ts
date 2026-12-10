import type { AmbientGrant, AmbientSource } from '../db/ambient.ts'
import { compatibleAmbientSource } from '../db/ambient.ts'
import type { AmbientBudget } from '../db/ambient-backfill.ts'
import type { OutboundHttp } from '../security/outbound-http.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { createAmbientProjection } from './broker-projection.ts'
import { BrokerError } from './broker-http.ts'
import { withRedactor } from './connector-redaction.ts'
import type { StoredTool } from './connector-tools.ts'
import type { AmbientReader } from './ambient-ingest.ts'
import { ambientAdapter, inboxSentScope, starredSentHint, starredSentScope } from './ambient-sources.ts'
import { ambientDetail, detailIdArg, downloadDriveFile, supportsRecord } from './ambient-source-details.ts'
import { nextToken, packet, toolArg, validObjectId, withinSourceWindow } from './ambient-source-types.ts'
import type { AmbientRecord, ReadWindow } from './ambient-source-types.ts'

type Account = { id: string; toolkit: string; label: string; connectedAccountId: string; tools: StoredTool[] }
type ExecuteResult = { ok: boolean; data?: unknown; preflightRejection?: 'tool_version_changed' | 'tool_not_found' }
type Execute = (name: string, version: string, args: unknown, signal: AbortSignal, fence: () => void) =>
  Promise<ExecuteResult>
type LiveHooks = {
  resolveLive?: (name: string, expectedIdentity: string) => string | undefined
  syncOnDrift?: () => Promise<void>
}
type PinnedTool = StoredTool & { version: string; identity: string }

const conversationArgs = ['channel', 'channel_id', 'conversation_id']

export function bindAmbientComposio(account: Account, execute: Execute, hooks?: LiveHooks) {
  const adapter = ambientAdapter(account.toolkit)
  if (!adapter) return
  function pinned(name: string | undefined): PinnedTool[] {
    const tool = account.tools.find((tool) => tool.name === name)
    return tool?.classifiedAccess === 'read' && tool.access === 'read' && tool.version && /^(?:latest|\d{8}_\d{2})$/u.test(tool.version)
      ? [{ ...tool, version: tool.version, identity: tool.ambientIdentity ?? (tool.version + ':' + tool.definitionHash) }] : []
  }
  const tool = adapter.listTools.flatMap(pinned).find((candidate) => adapter.supports?.(candidate.inputSchema.properties ?? {}, candidate.name) ?? true)
  const other = (adapter.moreListTools ?? []).flatMap(pinned)
  const extra = [other.find(({ name }) => name.includes('REPOSITORIES')), other.find(({ name }) => name.includes('ISSUES'))]
    .filter((candidate): candidate is PinnedTool => candidate !== undefined)
  const details = (adapter.optionalDetailTools ?? []).flatMap(pinned).filter(detailIdArg)
  const [conversation] = pinned(adapter.requiredWitness)
  const conversationArg = conversation && toolArg(conversation.inputSchema.properties ?? {}, conversationArgs)
  if (!tool || (adapter.requiredWitness && !conversationArg)) return
  const required = conversation ? [tool, conversation] : [tool]
  const source: AmbientSource = {
    connectorKind: 'composio', accountId: account.id, connectedAccountId: account.connectedAccountId,
    label: account.label, tools: Object.fromEntries([...required, ...extra, ...details].map(({ name, identity }) => [name, identity])),
    requiredTools: required.map(({ name }) => name), displayName: adapter.displayName, compatScopes: adapter.compatScopes,
    scope: adapter.scope, scopeHint: adapter.hint,
    narrower: adapter.scope === inboxSentScope ? { scope: starredSentScope, hint: starredSentHint } : undefined,
  }
  const binding = { accountId: account.id, toolName: tool.name, toolVersion: tool.identity, purpose: 'ambient_read' } as const
  return {
    source, adapter, binding, execute,
    resolveLive: hooks?.resolveLive, syncOnDrift: hooks?.syncOnDrift,
    tool, extra, details, conversation, conversationArg,
  }
}

type Binding = NonNullable<ReturnType<typeof bindAmbientComposio>>

async function authorizedRead(current: Binding, tool: StoredTool & { version: string }, args: object, signal: AbortSignal, fence: () => void,
  reserve: (budget: AmbientBudget) => void, kind: 'listCalls' | 'detailCalls', paginated = false,
) {
  const expectedIdentity = tool.ambientIdentity ?? (tool.version + ':' + tool.definitionHash)
  const triedVersion = current.resolveLive ? current.resolveLive(tool.name, expectedIdentity) : tool.version
  if (!triedVersion) throw new BrokerError(403, 'ambient_tool_denied')
  fence()
  reserve({ [kind]: 1 })
  let result = await current.execute(tool.name, triedVersion, args, signal, fence)
  fence()
  if (!result.ok && result.preflightRejection === 'tool_not_found') {
    await current.syncOnDrift?.().catch(() => undefined)
  } else if (!result.ok && result.preflightRejection === 'tool_version_changed'
    && current.syncOnDrift && current.resolveLive && !signal.aborted) {
    let nextVersion = current.resolveLive(tool.name, expectedIdentity)
    if (nextVersion === triedVersion) {
      await current.syncOnDrift().catch(() => undefined)
      nextVersion = current.resolveLive(tool.name, expectedIdentity)
    }
    if (nextVersion && /^\d{8}_\d{2}$/u.test(nextVersion) && nextVersion !== triedVersion && !signal.aborted) {
      fence()
      reserve({ [kind]: 1 })
      result = await current.execute(tool.name, nextVersion, args, signal, fence)
      fence()
    }
  }
  if (!result.ok) {
    if (paginated) throw new Error('ambient_page_token_rejected')
    throw new BrokerError(502, 'ambient_read_failed')
  }
  return result.data
}

function catalogPage(current: Binding, grant: AmbientGrant, window: ReadWindow) {
  const tools = [current.tool, ...current.extra.filter((candidate) => grant.tools[candidate.name] === candidate.identity)]
  if (tools.length === 1) return { tool: current.tool, window, next: (token?: string) => token }
  const marker = /^(\d+):(.*)$/u.exec(window.token ?? '')
  const index = Number(marker?.[1] ?? 0)
  const tool = tools[index]
  if (!tool) throw new Error('ambient_page_token_rejected')
  return {
    tool, window: { ...window, token: marker?.[2] || undefined },
    next: (token?: string) => token ? nextToken(index + ':' + token) : index + 1 < tools.length ? String(index + 1) + ':' : undefined,
  }
}

async function participatingRecords(records: AmbientRecord[], current: Binding, read: (tool: PinnedTool, args: object) => Promise<unknown>) {
  const { conversation, conversationArg } = current
  if (!conversation || !conversationArg) return records
  const membership = new Map<string, boolean>()
  const allowed = []
  for (const record of records) {
    const id = record.context
    if (id && !membership.has(id)) {
      const channel = packet(packet(await read(conversation, { [conversationArg]: id })).channel)
      membership.set(id, channel.id === id && (channel.is_member === true || channel.is_im === true || channel.is_mpim === true))
    }
    if (!id || membership.get(id)) allowed.push(record)
  }
  return allowed
}

function groupRecords(records: AmbientRecord[]) {
  const groups = new Map<string, AmbientRecord>()
  for (const record of records) {
    const key = record.group && validObjectId(record.group) ? record.group : record.id
    if ((groups.get(key)?.recordedAt ?? -1) < record.recordedAt) groups.set(key, record)
  }
  return [...groups.values()]
}

function s3UrlRedactions(raw: string) {
  try {
    const url = new URL(raw)
    return [
      raw,
      ...(url.pathname.length > 1 ? [url.origin + url.pathname] : []),
      ...(url.search.length > 1 ? [url.search.slice(1)] : []),
    ]
  } catch {
    return [raw]
  }
}

export function ambientConnectorPort(vault: VaultStore, list: () => Binding[], denied: () => void, credentials?: readonly string[],
  outbound?: OutboundHttp,
) {
  const projection = createAmbientProjection()
  function match(grant: AmbientGrant) {
    return list().find(({ source }) => compatibleAmbientSource(grant, source))
  }

  const read: AmbientReader = async (grant, requestedTool, window, signal, fence, reserve = () => undefined) => {
    const current = match(grant)
    if (!grant.enabled || !current || requestedTool !== current.binding.toolName || !Object.hasOwn(grant.tools, requestedTool)) {
      denied()
      throw new BrokerError(403, 'ambient_tool_denied')
    }
    const { adapter, binding } = current
    const catalog = catalogPage(current, grant, window)
    const { tool } = catalog
    const reply = await authorizedRead(current, tool, adapter.args(catalog.window, grant.scope, tool.inputSchema.properties ?? {}, tool.name),
      signal, fence, reserve, 'listCalls', Boolean(catalog.window.token))
    const page = adapter.parse(reply, catalog.window, grant.scope, tool.name)
    const detailRead = (selected: StoredTool & { version: string }, args: object) => authorizedRead(current, selected, args, signal, fence, reserve, 'detailCalls')
    const ranged = page.records.filter((record) => withinSourceWindow(record, window))
    const records = groupRecords(await participatingRecords(ranged, current, detailRead))
    const next = catalog.next(page.next)
    const details = current.details.filter((candidate) => grant.tools[candidate.name] === candidate.identity)
    const publicNames = new Map<AmbientRecord, string>()
    const batches = withRedactor(vault, (redact) => {
      projection.register(binding, { id: 'id', threadId: 'group', from: 'sender', subject: 'subject', updatedAt: 'recordedAt', snippet: 'snippet' })
      try {
        if (next && redact(next) !== next) throw new BrokerError(502, 'ambient_cursor_denied')
        for (const record of ranged) {
          const name = record.publicRepository
          if (name && redact(name) === name) publicNames.set(record, name)
        }
        const projected = []
        for (let offset = 0; offset < records.length; offset += 40) {
          projected.push(...projection.project(binding, records.slice(offset, offset + 40).map((record) => ({
            ...record, snippet: record.snippet ?? (details.length === 0 ? record.bodyText : undefined),
          })), redact))
        }
        return projected
      } finally {
        projection.remove(binding)
      }
    }, { credentials })
    const handles = new Map(batches.flatMap((row, index) => {
      const record = records[index]
      return record && row.id === record.id ? [[row, record] as const] : []
    }))
    return {
      rows: batches, next, timestamp: Number, limited: page.limited, fetched: page.records.length,
      privateRepositories: ranged.flatMap(({ privateRepository }) => privateRepository ? [privateRepository] : []),
      publicRepositories: [...publicNames.values()],
      repository: (row) => {
        const record = handles.get(row)
        return record && { isPrivate: record.privateRepository ? true : record.publicRepository ? false : undefined,
          publicRepository: publicNames.get(record) }
      },
      metadata: (row) => {
        const record = handles.get(row)
        if (!record) return
        return {
          ...(record.direction && { direction: record.direction }),
          ...(row.from && { sender: row.from }),
          sourceLabel: adapter.displayName,
        }
      },
      canPrefetch: (row) => {
        const record = handles.get(row)
        return Boolean(record && adapter.prefetchDetail === true && details.some((candidate) => supportsRecord(candidate, record)))
      },
      async detail(row) {
        const record = handles.get(row)
        if (!record) return
        const tool = details.find((candidate) => supportsRecord(candidate, record))
        let usedS3Url: string | undefined
        const download = outbound ? (url: string) => {
          usedS3Url = url
          return downloadDriveFile(url, outbound, signal, fence)
        } : undefined
        const text = tool ? await ambientDetail(record, tool, grant.scope, window, detailRead, download)
          : details.length === 0 ? record.bodyText : undefined
        if (!text) return
        fence()
        const extraCredentials = usedS3Url ? s3UrlRedactions(usedS3Url) : []
        return withRedactor(vault, (redact) => {
          projection.register(binding, { bodyText: 'bodyText' })
          try { return projection.project(binding, [{ bodyText: text }], redact, true)[0]?.bodyText }
          finally { projection.remove(binding) }
        }, { credentials: extraCredentials.length ? [...(credentials ?? []), ...extraCredentials] : credentials })
      },
    }
  }
  return { read, match }
}
