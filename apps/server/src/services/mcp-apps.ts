import { randomUUID } from 'node:crypto'
import { mcpAppSchema } from '@hachimi/protocol'
import type { AppGrants, McpDraftInput, McpPatch } from '@hachimi/protocol'
import { z } from 'zod'
import { vaultState } from '../db/broker.ts'
import { deleteAppRecord, listAppRecords, saveAppRecord } from '../db/apps.ts'
import type { OauthTransaction } from '../db/oauth-transactions.ts'
import type { ConnectorContext } from './apps-context.ts'
import { BrokerError } from './broker-http.ts'
import { connectorCredentialSchema } from './connector-credentials.ts'
import { withRedactor } from './connector-redaction.ts'
import { brokerDefinition, changeGrants, grantApproval, storedToolSchema, syncConnectorTools, toolView } from './connector-tools.ts'
import { parseMcpDraft, remoteEndpoint, validateMcpCredential } from './mcp-draft-parser.ts'
import { mcpOauthBinding, redeemMcpOauth, refreshMcpOauth, startMcpOauth } from './mcp-oauth.ts'
import { callRemoteMcp, discoverMcpTools } from './mcp-remote.ts'

const oauthSchema = z.object({
  clientId: z.string(),
  tokenEndpoint: z.string(),
  expiresAtMs: z.number().optional(),
  refreshCredential: connectorCredentialSchema.optional(),
})

const recordSchema = mcpAppSchema.omit({ hasCredential: true }).extend({
  revision: z.number(), epoch: z.number(), credential: connectorCredentialSchema.optional(),
  credentialHeader: z.string().optional(), tools: z.array(storedToolSchema),
  autoGrantMigrated: z.boolean().optional(),
  oauth: oauthSchema.optional(),
})
type McpRecord = z.infer<typeof recordSchema>

function resetRelaxedOverride(tool: McpRecord['tools'][number]) {
  return tool.classifiedAccess === 'read' && tool.access === 'write'
    ? { access: 'write' as const, approvalOverride: tool.approvalOverride ?? ('write' as const) }
    : { access: tool.classifiedAccess, approvalOverride: undefined }
}

export function createMcpApps(ctx: ConnectorContext) {
  const { db, vault, broker, outbound, oauth, credentials, registry } = ctx
  const records = new Map(listAppRecords(db, 'mcp').map((value) => {
    const record = recordSchema.parse(value)
    return [record.id, record] as const
  }))

  function epoch() { return vaultState(db).epoch }

  function usable(record: McpRecord) {
    return record.status === 'ready' && record.epoch === epoch()
  }

  function view(record: McpRecord) {
    const { id, endpoint, label, enabled, status, credential, tools } = record
    const current = record.epoch === epoch()
    return { id, endpoint, label, enabled: enabled && current, status: current ? status : 'reconnect_required' as const,
      hasCredential: Boolean(credential), tools: tools.map((tool) => toolView(current ? tool : { ...tool, granted: false })) }
  }

  function get(id: string) {
    const record = records.get(id)
    if (!record) throw new BrokerError(404, 'apps_mcp_missing')
    return record
  }

  function check(record: McpRecord) {
    if (get(record.id) !== record || record.epoch !== epoch()) throw new BrokerError(409, 'apps_connection_changed')
  }

  function headers(record: McpRecord) {
    if (!record.credential || !record.credentialHeader) return
    return credentials.use(record.credential, record.id, record.endpoint, (value) => ({ [record.credentialHeader!]: value }))
  }

  const refreshing = new Map<string, Promise<boolean>>()

  function sameCredential(current: McpRecord | undefined, prior: McpRecord, startEpoch: number) {
    return current && epoch() === startEpoch && current.epoch === startEpoch && current.endpoint === prior.endpoint
      && current.credential?.recordId === prior.credential?.recordId
      && current.oauth?.refreshCredential?.recordId === prior.oauth?.refreshCredential?.recordId
  }

  function sameRevision(current: McpRecord | undefined, prior: McpRecord, startEpoch: number) {
    return current && epoch() === startEpoch && current.epoch === prior.epoch
      && current.revision === prior.revision && current.endpoint === prior.endpoint
  }

  function markReconnectRequired(id: string) {
    const latest = records.get(id)
    if (!latest || latest.status === 'reconnect_required') return
    save({
      ...latest,
      enabled: false,
      status: 'reconnect_required',
      revision: latest.revision + 1,
      tools: latest.tools.map((tool) => ({ ...tool, granted: false })),
    })
  }

  async function refreshOauthToken(id: string): Promise<boolean> {
    const inflight = refreshing.get(id)
    if (inflight) return inflight
    const task = (async () => {
      const startEpoch = epoch()
      const prior = records.get(id)
      const oauthMeta = prior?.oauth
      const refreshCredential = oauthMeta?.refreshCredential
      if (!prior || !oauthMeta || !refreshCredential || prior.epoch !== startEpoch) return false
      const live = () => {
        const current = records.get(id)
        if (!current || !sameCredential(current, prior, startEpoch)) throw new BrokerError(409, 'apps_connection_changed')
        return current
      }
      try {
        const refreshToken = credentials.use(refreshCredential, prior.id, oauthMeta.tokenEndpoint, (value) => value)
        const refreshed = await refreshMcpOauth(
          outbound,
          { clientId: oauthMeta.clientId, tokenEndpoint: oauthMeta.tokenEndpoint, resource: prior.endpoint },
          refreshToken,
          live,
        )
        const current = live()
        const nextCredential = credentials.write(prior.id, prior.endpoint, refreshed.authorization)
        const nextRefreshCredential = refreshed.refreshToken
          ? credentials.write(prior.id, oauthMeta.tokenEndpoint, refreshed.refreshToken)
          : refreshCredential
        const expiresAtMs = refreshed.expiresIn !== undefined
          ? Date.now() + Math.floor(refreshed.expiresIn * 1000)
          : undefined
        const updated: McpRecord = {
          ...current,
          credential: nextCredential,
          credentialHeader: 'authorization',
          oauth: {
            clientId: oauthMeta.clientId,
            tokenEndpoint: oauthMeta.tokenEndpoint,
            ...(expiresAtMs !== undefined && { expiresAtMs }),
            refreshCredential: nextRefreshCredential,
          },
        }
        saveAppRecord(db, 'mcp', updated.id, updated)
        records.set(updated.id, updated)
        credentials.remove(prior.credential)
        if (refreshed.refreshToken) credentials.remove(refreshCredential)
        return true
      } catch (error) {
        const current = records.get(id)
        if (!sameCredential(current, prior, startEpoch)) throw new BrokerError(409, 'apps_connection_changed')
        if (current && error instanceof BrokerError && error.code === 'apps_mcp_auth_required') {
          const updated = { ...current, oauth: { ...oauthMeta, refreshCredential: undefined } }
          saveAppRecord(db, 'mcp', updated.id, updated)
          records.set(id, updated)
          credentials.remove(refreshCredential)
          markReconnectRequired(id)
        }
        return false
      }
    })()
    refreshing.set(id, task)
    try {
      return await task
    } finally {
      if (refreshing.get(id) === task) refreshing.delete(id)
    }
  }

  function publish(record: McpRecord) {
    if (!record.enabled || !usable(record)) return broker.disconnectAccount(record.id)
    broker.publishConnector({
      id: record.id, connectionId: record.credential?.recordId ?? record.id, label: record.label, endpoint: record.endpoint,
      credentials: () => {
        const current = records.get(record.id)
        return current ? (headers(current) ?? {}) : {}
      },
      tools: record.tools.filter(({ granted }) => granted).map((tool) => ({ ...brokerDefinition(tool), outputFields: tool.outputFields })),
      execute: async (name, args, signal, beforeSend) => {
        const current = records.get(record.id)
        if (current?.oauth?.refreshCredential && current.oauth.expiresAtMs !== undefined
          && Date.now() >= current.oauth.expiresAtMs - 60_000) {
          await refreshOauthToken(record.id)
        }
        const attempted = get(record.id)
        const attemptedEpoch = epoch()
        try {
          return await callRemoteMcp(outbound, record.endpoint, name, args, signal, beforeSend)
        } catch (error) {
          if (error instanceof BrokerError && error.code === 'apps_mcp_auth_required') {
            const latest = records.get(record.id)
            if (!sameCredential(latest, attempted, attemptedEpoch)) {
              // Another completed rotation leaves the connection revision intact.
              // A manual replacement changes the revision and retires this call.
              if (latest?.oauth && latest.credential?.recordId !== attempted.credential?.recordId
                && latest.revision === attempted.revision && latest.endpoint === attempted.endpoint
                && latest.epoch === attemptedEpoch && epoch() === attemptedEpoch) {
                return await callRemoteMcp(outbound, record.endpoint, name, args, signal, beforeSend)
              }
              throw new BrokerError(409, 'apps_connection_changed')
            }
            if (latest?.oauth?.refreshCredential && await refreshOauthToken(record.id)) {
              return await callRemoteMcp(outbound, record.endpoint, name, args, signal, beforeSend)
            }
            if (sameCredential(records.get(record.id), attempted, attemptedEpoch)) markReconnectRequired(record.id)
          }
          throw error
        }
      },
    })
  }

  function save(record: McpRecord) {
    saveAppRecord(db, 'mcp', record.id, record)
    records.set(record.id, record)
    publish(record)
    return view(record)
  }

  function invalidate(record: McpRecord) {
    broker.disconnectAccount(record.id)
    oauth.cancel('mcp', record.id)
  }

  function safeMetadata(input: { label: string; endpoint: string }, secret?: string) {
    const { label, endpoint } = input
    const supplied = secret ? [secret, secret.replace(/^Bearer /iu, '')] : []
    return withRedactor(vault, (redact) => {
      if (redact(endpoint) !== endpoint || supplied.some((value) => endpoint.includes(value)
        || endpoint.includes(encodeURIComponent(value)))) throw new BrokerError(400, 'apps_mcp_credential_invalid')
      const name = supplied.reduce((text, value) => text.replaceAll(value, '[已隐藏]'), redact(label))
      return { label: name.slice(0, 160), endpoint }
    })
  }

  registry.register('mcp', () => [...records.values()].filter((record) => record.enabled && usable(record)))
  if (vault.status().status === 'ready') {
    for (const record of records.values()) {
      if (!record.autoGrantMigrated) {
        const shouldRecover = record.enabled && usable(record) && record.tools.length > 0 && record.tools.every((tool) => !tool.granted && !tool.schemaChanged)
        const migrated: McpRecord = shouldRecover
          ? {
            ...record,
            tools: record.tools.map((tool) => ({ ...tool, granted: true, ...resetRelaxedOverride(tool) })),
            revision: record.revision + 1,
            autoGrantMigrated: true,
          }
          : { ...record, autoGrantMigrated: true }
        saveAppRecord(db, 'mcp', migrated.id, migrated)
        records.set(migrated.id, migrated)
        publish(migrated)
      } else {
        publish(record)
      }
    }
  }

  function prepareGrant(id: string, input: AppGrants) {
    vault.assertReady()
    const prior = get(id)
    check(prior)
    if (!usable(prior)) throw new BrokerError(409, 'apps_mcp_test_required')
    const startVaultEpoch = epoch()
    const tools = changeGrants(prior.tools, input)
    return {
      approval: grantApproval(prior.label, prior.tools, tools),
      run() {
        vault.assertReady()
        const current = get(id)
        if (epoch() !== startVaultEpoch || current.epoch !== prior.epoch || current.revision !== prior.revision
          || current.endpoint !== prior.endpoint) throw new BrokerError(409, 'apps_connection_changed')
        if (!usable(current)) throw new BrokerError(409, 'apps_mcp_test_required')
        return save({ ...current, tools, revision: current.revision + 1 })
      },
    }
  }

  return {
    parse(text: string) {
      vault.assertReady()
      const draft = parseMcpDraft(text)
      const { label, endpoint } = safeMetadata(draft, draft.credential?.value)
      return { label, endpoint, enabled: draft.enabled, credentialHeader: draft.credential?.header }
    },
    list() {
      vault.assertReady()
      return { servers: [...records.values()].map(view), budget: registry.budget() }
    },
    create(input: McpDraftInput | { text: string }) {
      vault.assertReady()
      if (records.size >= 64) throw new BrokerError(422, 'apps_mcp_limit')
      const draft = 'text' in input ? parseMcpDraft(input.text) : input
      const endpoint = remoteEndpoint(draft.endpoint)
      const secret = draft.credential && validateMcpCredential(draft.credential)
      const metadata = safeMetadata({ label: draft.label, endpoint }, secret?.value)
      const id = randomUUID()
      const credential = secret && credentials.write(id, endpoint, secret.value)
      return save({ id, ...metadata, credential, credentialHeader: secret?.header, revision: 1, epoch: epoch(),
        enabled: false, status: 'draft', tools: [], autoGrantMigrated: true })
    },
    patch(id: string, input: McpPatch) {
      vault.assertReady()
      const prior = get(id)
      const current = prior.epoch === epoch()
      const endpoint = input.endpoint === undefined ? prior.endpoint : remoteEndpoint(input.endpoint)
      const secret = input.credential && validateMcpCredential(input.credential)
      const metadata = safeMetadata({ label: input.label ?? prior.label, endpoint }, secret?.value)
      const replaced = endpoint !== prior.endpoint || input.credential !== undefined
      const enabled = input.enabled ?? (current && prior.enabled)
      if (input.enabled === true && (replaced || !usable(prior))) throw new BrokerError(409, 'apps_mcp_test_required')
      const revision = prior.revision + 1
      if (replaced) {
        const credential = secret ? credentials.write(id, endpoint, secret.value) : undefined
        invalidate(prior)
        const next = save({ ...prior, ...metadata, epoch: epoch(), revision, enabled: false, status: 'draft',
          credential, credentialHeader: secret?.header, oauth: undefined, tools: [] })
        credentials.remove(prior.credential)
        credentials.remove(prior.oauth?.refreshCredential)
        return next
      }
      const alreadyEnabled = prior.enabled && current
      const disabling = !enabled && prior.enabled
      const enabling = input.enabled === true && !alreadyEnabled
      if (!disabling && !enabling && metadata.label === prior.label) return view(prior)
      if (disabling) invalidate(prior)
      const tools = disabling
        ? prior.tools.map((tool) => ({ ...tool, granted: false, ...resetRelaxedOverride(tool) }))
        : enabling
          ? prior.tools.map((tool) => (tool.schemaChanged ? tool : { ...tool, granted: true, ...resetRelaxedOverride(tool) }))
          : prior.tools
      return save({ ...prior, ...metadata, enabled, revision, tools })
    },
    async test(id: string) {
      vault.assertReady()
      let prior = get(id)
      const startEpoch = epoch()
      const live = () => {
        const current = records.get(id)
        if (!sameRevision(current, prior, startEpoch)) throw new BrokerError(409, 'apps_connection_changed')
        prior = current!
        return current!
      }
      if (prior.oauth?.refreshCredential && prior.oauth.expiresAtMs !== undefined
        && Date.now() >= prior.oauth.expiresAtMs - 60_000) {
        await refreshOauthToken(id)
        if (epoch() === startEpoch && get(id).revision === prior.revision) {
          prior = get(id)
        }
      }
      try {
        let found: unknown[]
        try {
          found = await discoverMcpTools(outbound, prior.endpoint, () => {
            live()
            return headers(prior)
          })
        } catch (error) {
          if (error instanceof BrokerError && error.code === 'apps_mcp_auth_required' && prior.oauth?.refreshCredential) {
            const refreshed = await refreshOauthToken(id)
            if (epoch() !== startEpoch || get(id).revision !== prior.revision) {
              throw new BrokerError(409, 'apps_connection_changed')
            }
            prior = get(id)
            if (refreshed) {
              found = await discoverMcpTools(outbound, prior.endpoint, () => {
                live()
                return headers(prior)
              })
            } else {
              throw error
            }
          } else {
            throw error
          }
        }
        live()
        const tools = withRedactor(vault, (redact) => syncConnectorTools(found,
          prior.epoch === startEpoch ? prior.tools : [], redact))
        return save({ ...prior, status: 'ready', epoch: startEpoch, enabled: prior.epoch === startEpoch && prior.enabled,
          tools, revision: prior.revision + 1, autoGrantMigrated: true })
      } catch (error) {
        live()
        save({ ...prior, enabled: false, status: 'reconnect_required', revision: prior.revision + 1,
          tools: prior.tools.map((tool) => ({ ...tool, granted: false })) })
        throw error
      }
    },
    startOauth(id: string) {
      vault.assertReady()
      const record = get(id)
      const startEpoch = epoch()
      return startMcpOauth(outbound, oauth, id, record.endpoint, record.revision, (values) => {
        if (withRedactor(vault, (redact) => values.some((value) => redact(value) !== value))) {
          throw new BrokerError(502, 'apps_mcp_oauth_upstream_failed')
        }
        if (!sameRevision(records.get(id), record, startEpoch)) throw new BrokerError(409, 'apps_connection_changed')
      })
    },
    prepareRedeem(entry: OauthTransaction, callback: URLSearchParams) {
      const metadata = mcpOauthBinding(entry, callback)
      const prior = get(entry.target_id)
      if (metadata.revision !== prior.revision || entry.resource !== prior.endpoint) throw new BrokerError(409, 'apps_connection_changed')
      const startEpoch = epoch()
      const live = () => {
        const current = records.get(prior.id)
        if (!sameRevision(current, prior, startEpoch)) throw new BrokerError(409, 'apps_connection_changed')
        return current!
      }
      return async (verifier: string) => {
        const redeemed = await redeemMcpOauth(outbound, entry, metadata, verifier, () => { live() })
        const current = live()
        const credential = credentials.write(current.id, current.endpoint, redeemed.authorization)
        const refreshCredential = redeemed.refreshToken
          ? credentials.write(current.id, metadata.tokenEndpoint, redeemed.refreshToken)
          : undefined
        const expiresAtMs = redeemed.expiresIn !== undefined
          ? Date.now() + Math.floor(redeemed.expiresIn * 1000)
          : undefined
        broker.disconnectAccount(current.id)
        save({
          ...current,
          revision: current.revision + 1,
          enabled: false,
          status: 'draft',
          epoch: startEpoch,
          credential,
          credentialHeader: 'authorization',
          oauth: {
            clientId: metadata.clientId,
            tokenEndpoint: metadata.tokenEndpoint,
            ...(expiresAtMs !== undefined && { expiresAtMs }),
            ...(refreshCredential && { refreshCredential }),
          },
          tools: [],
        })
        credentials.remove(current.credential)
        credentials.remove(current.oauth?.refreshCredential)
      }
    },
    prepareGrant,
    grant: (id: string, input: AppGrants) => prepareGrant(id, input).run(),
    disconnect(id: string, remove: boolean) {
      const prior = get(id)
      invalidate(prior)
      if (remove) {
        deleteAppRecord(db, 'mcp', id)
        records.delete(id)
      } else {
        save({ ...prior, revision: prior.revision + 1, enabled: false, credential: undefined, credentialHeader: undefined,
          oauth: undefined, status: 'reconnect_required', tools: [] })
      }
      if (vault.status().status === 'ready') {
        credentials.remove(prior.credential)
        credentials.remove(prior.oauth?.refreshCredential)
      }
    },
  }
}
