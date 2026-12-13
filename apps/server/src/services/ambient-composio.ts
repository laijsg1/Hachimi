import type { AmbientGrant, AmbientSource } from '../db/ambient.ts'
import { compatibleAmbientSource } from '../db/ambient.ts'
import { AmbientBudgetExceeded } from '../db/ambient-lease.ts'
import type { AmbientBudget, AmbientBudgetLane } from '../db/ambient-backfill.ts'
import { limitBytes } from '../db/context-text.ts'
import type { OutboundHttp } from '../security/outbound-http.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { createAmbientProjection } from './broker-projection.ts'
import { BrokerError } from './broker-http.ts'
import { hash } from './broker-tools.ts'
import { withRedactor } from './connector-redaction.ts'
import type { StoredTool } from './connector-tools.ts'
import type { AlertSourceRecord, AmbientReader } from './ambient-ingest.ts'
import { sanitizePrivateAlertText } from './ambient-public-data.ts'
import { ambientAdapter, inboxSentScope, starredSentHint, starredSentScope } from './ambient-sources.ts'
import { ambientDetail, detailIdArg, downloadDriveBytes, downloadDriveFile, supportsRecord } from './ambient-source-details.ts'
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
  reserve: (budget: AmbientBudget, lane?: AmbientBudgetLane) => void, kind: 'listCalls' | 'detailCalls', paginated = false, lane?: AmbientBudgetLane,
) {
  const expectedIdentity = tool.ambientIdentity ?? (tool.version + ':' + tool.definitionHash)
  const triedVersion = current.resolveLive ? current.resolveLive(tool.name, expectedIdentity) : tool.version
  if (!triedVersion) throw new BrokerError(403, 'ambient_tool_denied')
  fence()
  reserve({ [kind]: 1 }, lane)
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
      reserve({ [kind]: 1 }, lane)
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

function formatThreadPart(record: AmbientRecord, body: string, includeSubject: boolean) {
  const subject = includeSubject && record.subject?.trim() ? record.subject.trim() : ''
  const text = body.trim()
  if (subject && text && !text.startsWith(subject)) return subject + '\n' + text
  return text || subject
}

function groupRecords(records: AmbientRecord[]) {
  const groups = new Map<string, { latest: AmbientRecord; members: AmbientRecord[] }>()
  for (const record of records) {
    const key = record.group && validObjectId(record.group) ? record.group : record.id
    const bucket = groups.get(key)
    if (!bucket) {
      groups.set(key, { latest: record, members: [record] })
      continue
    }
    if (!bucket.members.some((member) => member.id === record.id)) bucket.members.push(record)
    if (bucket.latest.recordedAt < record.recordedAt) bucket.latest = record
  }
  const grouped: AmbientRecord[] = []
  const groupMembers = new Map<AmbientRecord, AmbientRecord[]>()
  for (const { latest, members } of groups.values()) {
    if (members.length <= 1) {
      grouped.push(latest)
      continue
    }
    const ordered = [...members].sort((a, b) => a.recordedAt - b.recordedAt)
    const latestSubject = latest.subject?.trim() ?? ''
    const snippetParts = ordered
      .map((member) => formatThreadPart(
        member,
        member.snippet ?? member.bodyText ?? '',
        member !== latest && (member.subject?.trim() ?? '') !== latestSubject,
      ))
      .filter(Boolean)
    const bodyParts = ordered
      .map((member) => formatThreadPart(
        member,
        member.bodyText ?? member.snippet ?? '',
        member !== latest && (member.subject?.trim() ?? '') !== latestSubject,
      ))
      .filter(Boolean)
    const merged: AmbientRecord = {
      ...latest,
      ...(snippetParts.length > 0 && { snippet: limitBytes(snippetParts.join('\n---\n'), 2048) }),
      ...(ordered.some((member) => Boolean(member.bodyText)) && bodyParts.length > 0 && {
        bodyText: limitBytes(bodyParts.join('\n---\n'), 12_288),
      }),
    }
    grouped.push(merged)
    groupMembers.set(merged, ordered)
  }
  return { records: grouped, groupMembers }
}

function recordStableVersion(record: AmbientRecord, fallbackBody = false) {
  const snippet = record.snippet ?? (fallbackBody ? record.bodyText : undefined) ?? ''
  return hash(JSON.stringify(
    record.timeUnknown
      ? [record.id, record.subject ?? '', snippet]
      : [record.recordedAt, record.id, record.subject ?? '', snippet],
  ))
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
    const acceptsSort = Boolean(toolArg(tool.inputSchema.properties ?? {}, ['sort']))
    const effectiveWindow = acceptsSort ? { ...catalog.window, acceptsSort: true } : catalog.window
    const readLane: AmbientBudgetLane = window.alertOnly ? 'alerts' : 'radar'
    const reply = await authorizedRead(current, tool, adapter.args(effectiveWindow, grant.scope, tool.inputSchema.properties ?? {}, tool.name),
      signal, fence, reserve, 'listCalls', Boolean(catalog.window.token), readLane)
    const page = adapter.parse(reply, effectiveWindow, grant.scope, tool.name)
    const detailRead = (selected: StoredTool & { version: string }, args: object, lane: AmbientBudgetLane = readLane) =>
      authorizedRead(current, selected, args, signal, fence, reserve, 'detailCalls', false, lane)
    const ranged = page.records.filter((record) => withinSourceWindow(record, window))
    const participating = await participatingRecords(ranged, current, (selected, args) => detailRead(selected, args, readLane))
    const { records, groupMembers } = groupRecords(participating.filter((record) => !record.radarHidden))
    const next = catalog.next(page.next)
    const details = current.details.filter((candidate) => grant.tools[candidate.name] === candidate.identity)
    const publicNames = new Map<AmbientRecord, string>()
    const rawVersions = new Map<AmbientRecord, string>()
    for (const record of participating) {
      rawVersions.set(record, recordStableVersion(record, details.length === 0))
    }
    for (const [merged, members] of groupMembers) {
      const latest = members.at(-1)!
      rawVersions.set(merged, rawVersions.get(latest) ?? recordStableVersion(merged, details.length === 0))
    }
    const batches = withRedactor(vault, (redact) => {
      projection.register(binding, { id: 'id', threadId: 'group', from: 'sender', subject: 'subject', updatedAt: 'recordedAt', snippet: 'snippet' })
      try {
        if (next && redact(next) !== next) throw new BrokerError(502, 'ambient_cursor_denied')
        for (const record of ranged) {
          const name = record.publicRepository
          if (name && redact(name) === name) publicNames.set(record, name)
        }
        for (const [merged, members] of groupMembers) {
          const name = members.map((member) => publicNames.get(member)).find(Boolean)
          if (name) publicNames.set(merged, name)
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

    type RawDetailResult = { text: string; extraCredentials: string[] } | undefined
    const rawDetailCache = new Map<AmbientRecord, Promise<RawDetailResult>>()
    const resolvedRawDetails = new Map<AmbientRecord, RawDetailResult>()
    const participatingById = new Map(participating.map((record) => [record.id, record]))

    function fetchRawDetail(record: AmbientRecord, lane: AmbientBudgetLane = readLane): Promise<RawDetailResult> {
      fence()
      const existing = rawDetailCache.get(record)
      if (existing) return existing
      const pending = (async (): Promise<RawDetailResult> => {
        const tool = details.find((candidate) => supportsRecord(candidate, record, grant.scope))
        let usedS3Url: string | undefined
        const download = outbound ? (url: string) => {
          usedS3Url = url
          return downloadDriveFile(url, outbound, signal, fence)
        } : undefined
        const downloadBytes = outbound ? (url: string) => {
          usedS3Url = url
          return downloadDriveBytes(url, outbound, signal, fence)
        } : undefined
        const text = tool ? await ambientDetail(record, tool, grant.scope, window, (selected, args) => detailRead(selected, args, lane), download, downloadBytes)
          : details.length === 0 ? record.bodyText : undefined
        if (!text) {
          rawDetailCache.delete(record)
          resolvedRawDetails.delete(record)
          return undefined
        }
        fence()
        const extraCredentials = usedS3Url ? s3UrlRedactions(usedS3Url) : []
        const result = { text, extraCredentials }
        resolvedRawDetails.set(record, result)
        return result
      })().catch((error) => {
        rawDetailCache.delete(record)
        throw error
      })
      rawDetailCache.set(record, pending)
      return pending
    }

    function redactAlertText(text: string, extraCredentials: readonly string[]) {
      const merged = extraCredentials.length ? [...(credentials ?? []), ...extraCredentials] : credentials
      return withRedactor(vault, (redact) => sanitizePrivateAlertText(text, redact), { credentials: merged })
    }

    return {
      rows: batches, next, timestamp: Number, limited: page.limited, fetched: page.records.length,
      privateRepositories: ranged.flatMap(({ privateRepository }) => privateRepository ? [privateRepository] : []),
      publicRepositories: [...publicNames.values()],
      version: (row) => {
        const record = handles.get(row)
        return record && rawVersions.get(record)
      },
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
          ...(record.format && { format: record.format }),
          ...(record.sourceKind && { sourceKind: record.sourceKind }),
          ...(record.timeUnknown && { timeUnknown: true }),
          ...(record.repoUpdatedAt !== undefined && { repoUpdatedAt: record.repoUpdatedAt }),
          ...(record.listRank !== undefined && { listRank: record.listRank }),
          ...(record.starred && { starred: true }),
          ...(record.viewedRecently && { viewedRecently: true }),
          ...(record.modifiedByMe && { modifiedByMe: true }),
          sourceLabel: adapter.displayName,
        }
      },
      canPrefetch: (row) => {
        const record = handles.get(row)
        return Boolean(record && adapter.prefetchDetail === true && details.some((candidate) => supportsRecord(candidate, record, grant.scope)))
      },
      async detail(row) {
        const record = handles.get(row)
        if (!record) return
        const members = groupMembers.get(record)
        let rawText: string | undefined
        let extraCredentials: string[] = []
        if (members && members.length > 1) {
          const latest = members.at(-1)!
          const fetchSet = new Set<AmbientRecord>([latest])
          const priorNeedingDetail = members.slice(0, -1).reverse()
            .find((member) => !member.bodyText && (member.snippet?.trim().length ?? 0) < 400)
          if (priorNeedingDetail) fetchSet.add(priorNeedingDetail)
          const recentMembers = members.slice(-3)
          const parts: string[] = []
          const latestSubject = latest.subject?.trim() ?? ''
          for (const member of recentMembers) {
            const fetched = !fetchSet.has(member)
              ? undefined
              : member === latest
                ? await fetchRawDetail(member)
                : await fetchRawDetail(member).catch((error) => {
                  if (signal.aborted
                    || error instanceof AmbientBudgetExceeded
                    || (error instanceof Error && (error.message === 'ambient_read_denied' || error.message === 'ambient_tool_denied' || error.message === 'ambient_budget_exhausted'))) {
                    throw error
                  }
                  return undefined
                })
            if (fetched?.extraCredentials.length) extraCredentials.push(...fetched.extraCredentials)
            const body = fetched?.text ?? member.bodyText ?? member.snippet ?? ''
            const formatted = formatThreadPart(member, body, member !== latest && (member.subject?.trim() ?? '') !== latestSubject)
            if (formatted) parts.push(formatted)
          }
          if (parts.length > 0) rawText = parts.join('\n---\n')
        } else {
          const raw = await fetchRawDetail(record)
          if (!raw) return
          rawText = raw.text
          extraCredentials = raw.extraCredentials
        }
        if (!rawText) return
        return withRedactor(vault, (redact) => {
          projection.register(binding, { bodyText: 'bodyText' })
          try { return projection.project(binding, [{ bodyText: rawText }], redact, true)[0]?.bodyText }
          finally { projection.remove(binding) }
        }, { credentials: extraCredentials.length ? [...(credentials ?? []), ...extraCredentials] : credentials })
      },
      peekedAlertDetail(id) {
        const record = participatingById.get(id)
        const raw = record && resolvedRawDetails.get(record)
        if (!raw) return undefined
        const cleaned = redactAlertText(raw.text, raw.extraCredentials)
        return cleaned ? limitBytes(cleaned, 4096) : undefined
      },
      alertRecords(): AlertSourceRecord[] {
        return withRedactor(vault, (redact) => participating.map((record) => {
          const snippetRaw = record.snippet ?? (details.length === 0 ? record.bodyText : undefined) ?? ''
          const subject = limitBytes(sanitizePrivateAlertText(record.subject ?? '', redact), 512)
          const snippet = limitBytes(sanitizePrivateAlertText(snippetRaw, redact), 2048)
          const sender = record.sender ? limitBytes(sanitizePrivateAlertText(record.sender, redact), 320) : undefined
          const bodyText = record.bodyText ? limitBytes(sanitizePrivateAlertText(record.bodyText, redact), 4096) : undefined
          return {
            id: record.id,
            version: rawVersions.get(record) ?? recordStableVersion(record, details.length === 0),
            subject,
            snippet,
            updated: record.recordedAt,
            receivedAt: record.receivedAt ?? record.recordedAt,
            ...(record.direction && { direction: record.direction }),
            ...(sender && { sender }),
            ...(bodyText && { bodyText }),
            sourceLabel: adapter.displayName,
            getDetail: async () => {
              const raw = await fetchRawDetail(record, 'alerts')
              if (!raw) return undefined
              const cleaned = redactAlertText(raw.text, raw.extraCredentials)
              return cleaned ? limitBytes(cleaned, 4096) : undefined
            },
          }
        }), { credentials })
      },
    }
  }
  return { read, match }
}
