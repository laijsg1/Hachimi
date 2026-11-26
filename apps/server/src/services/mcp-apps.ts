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
import { brokerDefinition, changeGrants, storedToolSchema, syncConnectorTools, toolView } from './connector-tools.ts'
import { parseMcpDraft, remoteEndpoint, validateMcpCredential } from './mcp-draft-parser.ts'
import { mcpOauthBinding, redeemMcpOauth, startMcpOauth } from './mcp-oauth.ts'
import { callRemoteMcp, discoverMcpTools } from './mcp-remote.ts'

const recordSchema = mcpAppSchema.omit({ hasCredential: true }).extend({
  revision: z.number(), epoch: z.number(), credential: connectorCredentialSchema.optional(),
  credentialHeader: z.string().optional(), tools: z.array(storedToolSchema),
})
type McpRecord = z.infer<typeof recordSchema>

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

  function publish(record: McpRecord) {
    if (!record.enabled || !usable(record)) return broker.disconnectAccount(record.id)
    broker.publishConnector({
      id: record.id, connectionId: record.credential?.recordId ?? record.id, label: record.label, endpoint: record.endpoint,
      credentials: () => headers(record) ?? {},
      tools: record.tools.filter(({ granted }) => granted).map((tool) => ({ ...brokerDefinition(tool), outputFields: tool.outputFields })),
      execute: (name, args, signal, beforeSend) => callRemoteMcp(outbound, record.endpoint, name, args, signal, beforeSend),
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

  registry.register('mcp', () => [...records.values()].filter(usable))
  if (vault.status().status === 'ready') for (const record of records.values()) publish(record)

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
        enabled: false, status: 'draft', tools: [] })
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
          credential, credentialHeader: secret?.header, tools: [] })
        credentials.remove(prior.credential)
        return next
      }
      invalidate(prior)
      const tools = !enabled && prior.enabled ? prior.tools.map((tool) => ({ ...tool, granted: false })) : prior.tools
      registry.budget({ id, tools: current ? tools : [] })
      return save({ ...prior, ...metadata, enabled, revision, tools })
    },
    async test(id: string) {
      vault.assertReady()
      const prior = get(id)
      const startEpoch = epoch()
      function live() {
        if (get(id) !== prior || startEpoch !== epoch()) throw new BrokerError(409, 'apps_connection_changed')
      }
      try {
        const found = await discoverMcpTools(outbound, prior.endpoint, () => {
          live()
          return headers(prior)
        })
        live()
        const tools = withRedactor(vault, (redact) => syncConnectorTools(found,
          prior.epoch === startEpoch ? prior.tools : [], redact))
        registry.budget({ id, tools })
        return save({ ...prior, status: 'ready', epoch: startEpoch, enabled: prior.epoch === startEpoch && prior.enabled,
          tools, revision: prior.revision + 1 })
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
        if (get(id) !== record || startEpoch !== epoch()) throw new BrokerError(409, 'apps_connection_changed')
      })
    },
    prepareRedeem(entry: OauthTransaction, callback: URLSearchParams) {
      const metadata = mcpOauthBinding(entry, callback)
      const prior = get(entry.target_id)
      if (metadata.revision !== prior.revision || entry.resource !== prior.endpoint) throw new BrokerError(409, 'apps_connection_changed')
      const startEpoch = epoch()
      const live = () => {
        if (get(prior.id) !== prior || startEpoch !== epoch()) throw new BrokerError(409, 'apps_connection_changed')
      }
      return async (verifier: string) => {
        const value = await redeemMcpOauth(outbound, entry, metadata, verifier, live)
        live()
        const credential = credentials.write(prior.id, prior.endpoint, value)
        broker.disconnectAccount(prior.id)
        save({ ...prior, revision: prior.revision + 1, enabled: false, status: 'draft', epoch: startEpoch,
          credential, credentialHeader: 'authorization', tools: [] })
        credentials.remove(prior.credential)
      }
    },
    grant(id: string, input: AppGrants) {
      vault.assertReady()
      const prior = get(id)
      check(prior)
      if (!usable(prior)) throw new BrokerError(409, 'apps_mcp_test_required')
      const tools = changeGrants(prior.tools, input)
      registry.budget({ id, tools })
      return save({ ...prior, tools, revision: prior.revision + 1 })
    },
    disconnect(id: string, remove: boolean) {
      const prior = get(id)
      invalidate(prior)
      if (remove) {
        deleteAppRecord(db, 'mcp', id)
        records.delete(id)
      } else {
        save({ ...prior, revision: prior.revision + 1, enabled: false, credential: undefined, credentialHeader: undefined,
          status: 'reconnect_required', tools: [] })
      }
      if (vault.status().status === 'ready') credentials.remove(prior.credential)
    },
  }
}
