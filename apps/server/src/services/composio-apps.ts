import { randomUUID } from 'node:crypto'
import { composioAccountSchema, composioKeySchema } from '@hachimi/protocol'
import type { AppGrants, ComposioAccountCreate } from '@hachimi/protocol'
import { z } from 'zod'
import { vaultState } from '../db/broker.ts'
import { getAppSetting, listAppRecords, saveAppRecord, saveAppSetting } from '../db/apps.ts'
import type { OauthTransaction } from '../db/oauth-transactions.ts'
import type { ConnectorContext } from './apps-context.ts'
import { BrokerError } from './broker-http.ts'
import { createComposioClient, firstToolkit, trialRead, trialWrite } from './composio-client.ts'
import { connectorCredentialSchema } from './connector-credentials.ts'
import { withRedactor } from './connector-redaction.ts'
import { brokerDefinition, changeGrants, storedToolSchema, syncConnectorTools, toolView } from './connector-tools.ts'

const keySetting = 'composio_key_v1'
const keySchema = z.strictObject({
  credential: connectorCredentialSchema, last4: z.string().length(4), unlocked: z.boolean(), epoch: z.number(),
})
const accountSchema = composioAccountSchema.extend({
  tools: z.array(storedToolSchema), keyRecordId: z.string().optional(), revision: z.number(), verification: z.array(z.enum(['read', 'write'])),
})
const bindingSchema = z.object({
  challenge: z.string(), connectedAccountId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
  authConfigId: z.string(), revision: z.number(), keyId: z.string(),
})
type Account = z.infer<typeof accountSchema>
type Project = z.infer<typeof keySchema>

export function createComposioApps(ctx: ConnectorContext, base?: string) {
  const { db, vault, broker, outbound, oauth, credentials, registry } = ctx
  const client = createComposioClient(outbound, base)
  const accounts = new Map(listAppRecords(db, 'composio').map((value) => {
    const account = accountSchema.parse(value)
    return [account.id, account] as const
  }))
  let project = keySchema.optional().parse(getAppSetting(db, keySetting))

  function activeProject() {
    return project?.epoch === vaultState(db).epoch ? project : undefined
  }

  function ready(account: Account, current: Project | undefined) {
    return Boolean(current && account.status === 'ready' && account.keyRecordId === current.credential.recordId)
  }

  function requireProject() {
    vault.assertReady()
    const current = activeProject()
    if (!current) throw new BrokerError(409, 'apps_composio_key_required')
    return current
  }

  function headers(current: Project) {
    if (activeProject()?.credential.recordId !== current.credential.recordId) throw new BrokerError(409, 'apps_connection_changed')
    return credentials.use(current.credential, keySetting, client.issuer, (value) => ({ 'x-api-key': value }))
  }

  function get(id: string) {
    const account = accounts.get(id)
    if (!account) throw new BrokerError(404, 'apps_composio_account_missing')
    return account
  }

  function check(account: Account, key: Project) {
    if (get(account.id) !== account || activeProject()?.credential.recordId !== key.credential.recordId) {
      throw new BrokerError(409, 'apps_connection_changed')
    }
  }

  function store(account: Account) {
    saveAppRecord(db, 'composio', account.id, account)
    accounts.set(account.id, account)
  }

  function view(account: Account, current: Project | undefined) {
    const { id, label, toolkit, status, connectedAccountId, tools } = account
    const connected = ready(account, current)
    return { id, label, toolkit, connectedAccountId: connected ? connectedAccountId : undefined,
      status: connected || status === 'draft' ? status : 'reconnect_required' as const,
      tools: tools.map((tool) => toolView(connected ? tool : { ...tool, granted: false })) }
  }

  function verify(id: string, key: Project, name: string, access: 'read' | 'write' | 'vault') {
    const current = activeProject()
    if (!current || current.unlocked || current.credential.recordId !== key.credential.recordId) return
    const account = get(id)
    const step = name === trialRead && access === 'read' ? 'read' : name === trialWrite && access === 'write' ? 'write' : undefined
    if (!step || account.toolkit !== firstToolkit || account.verification.includes(step)) return
    const verification: Account['verification'] = [...account.verification, step]
    store({ ...account, verification })
    if (verification.length === 2) {
      const unlocked = { ...current, unlocked: true }
      saveAppSetting(db, keySetting, unlocked)
      project = unlocked
    }
  }

  function publish(account: Account) {
    const key = activeProject()
    const { connectedAccountId, id, label, tools } = account
    if (!key || !connectedAccountId || !ready(account, key)) return broker.disconnectAccount(id)
    const granted = tools.filter(({ granted }) => granted)
    const versions = new Map(granted.map(({ name, version }) => [name, version ?? 'latest']))
    broker.publishConnector({
      id, connectionId: connectedAccountId, targetAccountId: connectedAccountId, label, endpoint: client.issuer,
      credentials: () => headers(key),
      tools: granted.map((tool) => ({ ...brokerDefinition(tool), outputFields: tool.outputFields })),
      execute: (name, args, signal, beforeSend) => client.execute(name, connectedAccountId, id, versions.get(name)!, args, signal, beforeSend),
      verified: (tool) => verify(id, key, tool.name, tool.access),
    })
  }

  function save(account: Account) {
    store(account)
    publish(account)
    return view(account, activeProject())
  }

  function invalidate(account: Account) {
    broker.disconnectAccount(account.id)
    oauth.cancel('composio', account.id)
  }

  function resetAccounts() {
    for (const account of accounts.values()) {
      invalidate(account)
      save({ ...account, status: 'reconnect_required', revision: account.revision + 1,
        connectedAccountId: undefined, keyRecordId: undefined, tools: [], verification: [] })
    }
  }

  registry.register('composio', () => [...accounts.values()].filter((account) => ready(account, activeProject())))
  if (vault.status().status === 'ready') for (const account of accounts.values()) publish(account)

  return {
    list() {
      vault.assertReady()
      const current = activeProject()
      return { configured: Boolean(current), keyLast4Hint: current?.last4, catalogUnlocked: current?.unlocked ?? false,
        firstToolkit, accounts: [...accounts.values()].map((account) => view(account, current)), budget: registry.budget() }
    },
    setKey(key: string) {
      vault.assertReady()
      if (!composioKeySchema.safeParse({ key }).success) throw new BrokerError(400, 'apps_composio_key_invalid')
      const prior = project
      const credential = credentials.write(keySetting, client.issuer, key)
      const current = { credential, last4: key.slice(-4), unlocked: false, epoch: vaultState(db).epoch }
      saveAppSetting(db, keySetting, current)
      project = current
      resetAccounts()
      credentials.remove(prior?.credential)
    },
    deleteKey() {
      const prior = project
      if (!prior) return
      saveAppSetting(db, keySetting, undefined)
      project = undefined
      resetAccounts()
      if (vault.status().status === 'ready') credentials.remove(prior.credential)
    },
    create(input: ComposioAccountCreate) {
      const current = requireProject()
      if (!current.unlocked && (input.toolkit !== firstToolkit || [...accounts.values()].some(({ status }) => status !== 'reconnect_required'))) {
        throw new BrokerError(409, 'apps_composio_trial_required')
      }
      if (accounts.size >= 64) throw new BrokerError(422, 'apps_composio_accounts_limit')
      const label = withRedactor(vault, (redact) => redact(input.label).slice(0, 160))
      if (withRedactor(vault, (redact) => redact(input.toolkit)) !== input.toolkit) throw new BrokerError(400, 'apps_composio_toolkit_invalid')
      return save({ ...input, label, id: randomUUID(), status: 'draft', tools: [], revision: 1, verification: [] })
    },
    async connect(id: string) {
      const key = requireProject()
      const account = get(id)
      if (ready(account, key)) throw new BrokerError(409, 'apps_composio_already_connected')
      if (!key.unlocked && account.toolkit !== firstToolkit) throw new BrokerError(409, 'apps_composio_trial_required')
      const pending = oauth.start({ kind: 'composio', targetId: id, issuer: client.issuer, resource: account.toolkit })
      const callback = new URL(pending.redirectUri)
      callback.searchParams.set('state', pending.state)
      callback.searchParams.set('binding', pending.challenge)
      callback.searchParams.set('iss', client.issuer)
      callback.searchParams.set('resource', account.toolkit)
      const link = await client.connect(account.toolkit, id, callback.href, () => {
        check(account, key)
        return headers(key)
      })
      check(account, key)
      const safe = withRedactor(vault, (redact) =>
        [link.connectedAccountId, link.authConfigId, link.authorizeUrl].every((value) => redact(value) === value))
      if (!safe) throw new BrokerError(502, 'apps_composio_upstream_failed')
      pending.save({ connectedAccountId: link.connectedAccountId, authConfigId: link.authConfigId,
        revision: account.revision, keyId: key.credential.recordId })
      return { authorizeUrl: link.authorizeUrl, state: pending.state, expiresAtMs: pending.expiresAtMs }
    },
    prepareRedeem(entry: OauthTransaction, callback: URLSearchParams) {
      const current = requireProject()
      const account = get(entry.target_id)
      const binding = bindingSchema.parse(JSON.parse(entry.metadata))
      const returned = callback.get('connected_account_id') ?? callback.get('connectedAccountId')
      if (entry.issuer !== client.issuer || entry.resource !== account.toolkit || binding.revision !== account.revision
        || binding.keyId !== current.credential.recordId || callback.get('binding') !== binding.challenge
        || callback.get('iss') !== client.issuer || callback.get('resource') !== account.toolkit
        || returned !== binding.connectedAccountId || callback.get('status') !== 'success' || callback.has('error') || ready(account, current)) {
        throw new BrokerError(400, 'apps_oauth_callback_invalid')
      }
      return async () => {
        const result = await client.confirm(binding.connectedAccountId, () => {
          check(account, current)
          return headers(current)
        })
        check(account, current)
        if (result.id !== binding.connectedAccountId || result.user_id !== account.id || result.toolkit.slug !== account.toolkit
          || result.auth_config.id !== binding.authConfigId
          || [...accounts.values()].some((value) => value.connectedAccountId === result.id)) {
          throw new BrokerError(400, 'apps_oauth_callback_invalid')
        }
        save({ ...account, connectedAccountId: result.id, keyRecordId: current.credential.recordId, status: 'ready', revision: account.revision + 1 })
      }
    },
    async sync(id: string) {
      const key = requireProject()
      const account = get(id)
      if (!ready(account, key)) throw new BrokerError(409, 'apps_composio_connect_required')
      const values = await client.tools(account.toolkit, key.unlocked, () => {
        check(account, key)
        return headers(key)
      })
      check(account, key)
      const tools = withRedactor(vault, (redact) => syncConnectorTools(values, account.tools, redact))
      registry.budget({ id, tools })
      return save({ ...account, tools, revision: account.revision + 1 })
    },
    grant(id: string, input: AppGrants) {
      const key = requireProject()
      const account = get(id)
      if (!ready(account, key)) throw new BrokerError(409, 'apps_composio_connect_required')
      if (!key.unlocked && input.tools.some(({ name, granted, access }) => granted &&
        (account.toolkit !== firstToolkit || (name !== trialRead && name !== trialWrite) || (name === trialRead && access === 'write')))) {
        throw new BrokerError(409, 'apps_composio_trial_required')
      }
      const tools = changeGrants(account.tools, input)
      registry.budget({ id, tools })
      return save({ ...account, tools, revision: account.revision + 1 })
    },
    async disconnect(id: string) {
      const account = get(id)
      const current = activeProject()
      invalidate(account)
      const result = save({ ...account, status: 'reconnect_required', revision: account.revision + 1,
        connectedAccountId: undefined, keyRecordId: undefined, tools: [], verification: [] })
      if (current && ready(account, current) && account.connectedAccountId && vault.status().status === 'ready') {
        await client.disconnect(account.connectedAccountId, () => headers(current))
      }
      return result
    },
  }
}
