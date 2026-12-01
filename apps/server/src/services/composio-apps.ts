import { randomUUID } from 'node:crypto'
import { appHttpsUrlSchema, appToolNameSchema, composioAccountSchema, composioKeySchema, composioToolkitSchema } from '@hachimi/protocol'
import type { AppGrants, ComposioAccountCreate } from '@hachimi/protocol'
import { z } from 'zod'
import { vaultState } from '../db/broker.ts'
import { getAppSetting, listAppRecords, saveAppRecord, saveAppSetting } from '../db/apps.ts'
import type { OauthTransaction } from '../db/oauth-transactions.ts'
import { bindAmbientComposio } from './ambient-composio.ts'
import type { ConnectorContext } from './apps-context.ts'
import { BrokerError } from './broker-http.ts'
import { createComposioBrokerClient } from './composio-broker-client.ts'
import { createComposioInstallation } from './composio-installation.ts'
import type { ComposioInstallation } from './composio-installation.ts'
import { createComposioClient, firstToolkit } from './composio-client.ts'
import { connectorCredentialSchema } from './connector-credentials.ts'
import { withRedactor } from './connector-redaction.ts'
import { brokerDefinition, changeGrants, storedToolSchema, syncConnectorTools, toolView } from './connector-tools.ts'

const keySetting = 'composio_key_v1'
const keySchema = z.strictObject({
  credential: connectorCredentialSchema, last4: z.string().length(4), unlocked: z.boolean(), epoch: z.number(),
})
const accountSchema = composioAccountSchema.extend({
  provider: z.literal('managed').optional(), tools: z.array(storedToolSchema), keyRecordId: z.string().optional(), revision: z.number(), verification: z.array(z.enum(['read', 'write'])),
})
const bindingSchema = z.object({
  challenge: z.string(), connectedAccountId: appToolNameSchema.optional(), accountAlias: z.string().optional(),
  authConfigId: z.string().optional(), revision: z.number(), keyId: z.string(),
})
type Account = z.infer<typeof accountSchema>
type Project = z.infer<typeof keySchema>
type Connection = Project | ComposioInstallation

function managedConnection(connection: Connection): connection is ComposioInstallation {
  return 'installationId' in connection
}

function installationRejected(error: unknown) {
  return error instanceof BrokerError && error.code === 'apps_composio_installation_rejected'
}

export function createComposioApps(ctx: ConnectorContext, base?: string, brokerUrl?: string) {
  const { db, vault, broker, outbound, oauth, credentials, registry } = ctx
  const client = createComposioClient(outbound, base)
  const managed = brokerUrl ? createComposioBrokerClient(brokerUrl, outbound) : undefined
  const installation = managed && createComposioInstallation(ctx, managed, retireInstallation)
  const accounts = new Map(listAppRecords(db, 'composio').map((value) => {
    const account = accountSchema.parse(value)
    return [account.id, account] as const
  }))
  let project = keySchema.optional().parse(getAppSetting(db, keySetting))

  function activeProject() {
    return project?.epoch === vaultState(db).epoch ? project : undefined
  }

  function accountConnection(account: Account) {
    return account.provider === 'managed' ? installation?.current() : activeProject()
  }

  function ready(account: Account, connection = accountConnection(account)) {
    return Boolean(connection && account.status === 'ready' && account.connectedAccountId
      && account.keyRecordId === connection.credential.recordId)
  }

  function requireSetup() {
    vault.assertReady()
    if (!activeProject() && !installation) throw new BrokerError(409, 'apps_composio_key_required')
  }

  function requireConnected(account: Account) {
    requireSetup()
    const connection = accountConnection(account)
    if (!connection || !account.connectedAccountId || !ready(account, connection)) {
      throw new BrokerError(409, 'apps_composio_connect_required')
    }
    return { connection, connectedId: account.connectedAccountId }
  }

  function issuer(connection: Connection) {
    return managedConnection(connection) ? connection.issuer : client.issuer
  }

  function headers(connection: Connection) {
    if (managedConnection(connection)) return installation!.headers(connection)
    if (activeProject() !== connection) throw new BrokerError(409, 'apps_connection_changed')
    return credentials.use(connection.credential, keySetting, client.issuer, (value) => ({ 'x-api-key': value }))
  }

  function get(id: string) {
    const account = accounts.get(id)
    if (!account) throw new BrokerError(404, 'apps_composio_account_missing')
    return account
  }

  function check(account: Account, connection: Connection, connecting = false) {
    const current = connecting ? activeProject() ?? installation?.current() : accountConnection(account)
    if (get(account.id) !== account || current !== connection) throw new BrokerError(409, 'apps_connection_changed')
  }

  function beforeSend(account: Account, connection: Connection, connecting = false) {
    return () => {
      check(account, connection, connecting)
      return headers(connection)
    }
  }

  function store(account: Account) {
    saveAppRecord(db, 'composio', account.id, account)
    accounts.set(account.id, account)
  }

  function view(account: Account) {
    const { id, label, toolkit, status, connectedAccountId, tools } = account
    const connected = ready(account)
    return { id, label, toolkit, connectedAccountId: connected ? connectedAccountId : undefined,
      status: connected || status === 'draft' ? status : 'reconnect_required' as const,
      tools: tools.map((tool) => toolView(connected ? tool : { ...tool, granted: false })) }
  }

  let ambientChanged: (() => void) | undefined
  const disconnecting = new Map<string, number>()

  function ambientAccounts() {
    if (vault.status().status !== 'ready') return []
    return [...accounts.values()].flatMap((account) => {
      const connection = accountConnection(account)
      if (!connection || !account.connectedAccountId || !ready(account, connection) || disconnecting.has(account.id)) return []
      const authorize = beforeSend(account, connection)
      const execute = managedConnection(connection)
        ? (name: string, version: string, args: unknown, signal: AbortSignal, fence: () => void) =>
          managed!.execute(name, account.connectedAccountId!, version, args, signal, () => { fence(); return authorize() })
        : (name: string, version: string, args: unknown, signal: AbortSignal, fence: () => void) =>
          client.execute(name, account.connectedAccountId!, account.id, version, args, signal, () => { fence(); return authorize() })
      const binding = bindAmbientComposio({ ...account, connectedAccountId: account.connectedAccountId }, execute)
      return binding ? [binding] : []
    })
  }

  function publish(account: Account) {
    const key = accountConnection(account)
    const { connectedAccountId, id, label, tools } = account
    if (!key || !connectedAccountId || !ready(account, key)) return broker.disconnectAccount(id)
    const granted = tools.filter(({ granted }) => granted)
    const versions = new Map(granted.map(({ name, version }) => [name, version ?? 'latest']))
    broker.publishConnector({
      id, connectionId: connectedAccountId, targetAccountId: connectedAccountId, label, endpoint: issuer(key),
      credentials: () => headers(key),
      tools: granted.map((tool) => ({ ...brokerDefinition(tool), outputFields: tool.outputFields })),
      execute: (name, args, signal, beforeSend) => managedConnection(key)
        ? managed!.execute(name, connectedAccountId, versions.get(name)!, args, signal, beforeSend)
        : client.execute(name, connectedAccountId, id, versions.get(name)!, args, signal, beforeSend),
    })
  }

  function save(account: Account) {
    store(account)
    publish(account)
    ambientChanged?.()
    return view(account)
  }

  function invalidate(account: Account) {
    broker.disconnectAccount(account.id)
    oauth.cancel('composio', account.id)
  }

  function reset(account: Account) {
    invalidate(account)
    return save({ ...account, status: 'reconnect_required', revision: account.revision + 1,
      connectedAccountId: undefined, keyRecordId: undefined, tools: [], verification: [] })
  }

  function resetCustomAccounts() {
    for (const account of accounts.values()) {
      if (account.provider !== 'managed') reset(account)
    }
  }

  function retireInstallation(entry: ComposioInstallation) {
    for (const account of accounts.values()) {
      if (account.provider === 'managed' && account.keyRecordId === entry.credential.recordId) reset(account)
    }
  }

  async function useInstallation<T>(operation: (entry: ComposioInstallation) => Promise<T>): Promise<T> {
    const current = await installation!.ensure()
    try {
      return await operation(current)
    } catch (error) {
      if (!installationRejected(error)) throw error
      installation!.forget(current)
      return operation(await installation!.ensure())
    }
  }

  registry.register('composio', () => [...accounts.values()].filter((account) => ready(account)))
  if (vault.status().status === 'ready') {
    installation?.existing()
    for (const account of accounts.values()) publish(account)
  }

  function list() {
    vault.assertReady()
    const current = activeProject()
    return { configured: Boolean(current || installation), keyLast4Hint: current?.last4, catalogUnlocked: Boolean(current || installation),
      managedBroker: Boolean(installation && !current), firstToolkit, accounts: [...accounts.values()].map(view), budget: registry.budget() }
  }

  async function fetchTools(account: Account, connection: Connection, connectedId: string, connecting = false) {
    const authorize = beforeSend(account, connection, connecting)
    const values = managedConnection(connection)
      ? await managed!.tools(connectedId, authorize)
      : await client.tools(account.toolkit, authorize)
    check(account, connection, connecting)
    return withRedactor(vault, (redact) => syncConnectorTools(values, account.tools, redact, account.toolkit))
  }

  async function sync(id: string) {
    const account = get(id)
    const { connection, connectedId } = requireConnected(account)
    const tools = await fetchTools(account, connection, connectedId)
    return save({ ...account, tools, revision: account.revision + 1 })
  }

  function prepareGrant(id: string, input: AppGrants) {
    const account = get(id)
    const { connection } = requireConnected(account)
    if (disconnecting.has(id)) throw new BrokerError(409, 'apps_connection_changed')
    const tools = changeGrants(account.tools, input)
    const prior = new Map(account.tools.map((tool) => [tool.name, tool]))
    const permissionChanges = tools.flatMap(({ name, granted, access, classifiedAccess }) => {
      const previous = prior.get(name)!
      const enablesWrite = classifiedAccess === 'write' && granted && (!previous.granted || previous.schemaChanged)
      const removesApproval = classifiedAccess === 'write' && previous.access === 'write' && access === 'read'
      if (!enablesWrite && !removesApproval) return []
      return [name + (access === 'read' ? '（免逐次确认）' : '（执行前确认）')]
    })
    return {
      approval: permissionChanges.length ? {
        action: `修改「${account.label}」的写入工具权限`,
        targetSummary: '涉及工具：' + permissionChanges.join('、') + '\n这些工具可以修改外部应用的数据。',
      } : undefined,
      run() {
        requireConnected(account)
        check(account, connection)
        if (disconnecting.has(id)) throw new BrokerError(409, 'apps_connection_changed')
        return save({ ...account, tools, revision: account.revision + 1 })
      },
    }
  }

  return {
    list, ambientAccounts,
    listConnected() {
      vault.assertReady()
      return [...accounts.values()].filter((account) => ready(account) && !disconnecting.has(account.id))
        .map(({ id, label, toolkit, tools }) => ({
          id, label, toolkit, tools: tools.map(({ name, classifiedAccess, access, granted, schemaChanged }) =>
            ({ name, classifiedAccess, access, granted, schemaChanged })),
        }))
    },
    prepareGrant,
    observeAmbient(changed: () => void) { ambientChanged = changed },
    async refresh() {
      vault.assertReady()
      const current = installation?.existing()
      const linked = [...accounts.values()].filter((account) => account.provider === 'managed' && ready(account))
      if (current && linked.length) {
        const remote = await managed!.accounts(() => headers(current)).catch((error: unknown) => {
          if (installationRejected(error)) installation!.forget(current)
          return undefined
        })
        if (remote && installation?.current() === current) {
          for (const account of linked) {
            if (accounts.get(account.id) === account && !remote.some((item) => item.id === account.connectedAccountId
                && item.toolkit === account.toolkit && item.status === 'ACTIVE' && !item.isDisabled)) reset(account)
          }
        }
      }
      return list()
    },
    async catalog(query: string) {
      vault.assertReady()
      if (!managed || activeProject()) return { toolkits: [] }
      const items = await useInstallation((entry) => managed.catalog(query, () => headers(entry)))
      return withRedactor(vault, (redact) => ({
        toolkits: items.flatMap(({ slug, name, description, logo, managedAuth }) => {
          if (redact(slug) !== slug) return []
          const safeLogo = appHttpsUrlSchema.safeParse(logo && redact(logo))
          const toolkit = composioToolkitSchema.safeParse({
            slug, name: redact(name).replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, 160) || slug,
            description: description && redact(description).slice(0, 4096), logo: safeLogo.data, managedAuth,
          })
          return toolkit.success ? [toolkit.data] : []
        }),
      }))
    },
    setKey(key: string) {
      vault.assertReady()
      if (!composioKeySchema.safeParse({ key }).success) throw new BrokerError(400, 'apps_composio_key_invalid')
      const prior = project
      const credential = credentials.write(keySetting, client.issuer, key)
      const current = { credential, last4: key.slice(-4), unlocked: true, epoch: vaultState(db).epoch }
      saveAppSetting(db, keySetting, current)
      project = current
      resetCustomAccounts()
      credentials.remove(prior?.credential)
    },
    deleteKey() {
      const prior = project
      if (!prior) return
      saveAppSetting(db, keySetting, undefined)
      project = undefined
      resetCustomAccounts()
      if (vault.status().status === 'ready') credentials.remove(prior.credential)
    },
    create(input: ComposioAccountCreate) {
      requireSetup()
      if (accounts.size >= 64) throw new BrokerError(422, 'apps_composio_accounts_limit')
      const label = withRedactor(vault, (redact) => redact(input.label).slice(0, 160))
      if (withRedactor(vault, (redact) => redact(input.toolkit)) !== input.toolkit) throw new BrokerError(400, 'apps_composio_toolkit_invalid')
      return save({ ...input, label, provider: installation && !activeProject() ? 'managed' : undefined, id: randomUUID(), status: 'draft', tools: [], revision: 1, verification: [] })
    },
    async connect(id: string) {
      requireSetup()
      const account = get(id)
      if (ready(account)) throw new BrokerError(409, 'apps_composio_already_connected')

      async function start(connection: Connection) {
        check(account, connection, true)
        const origin = issuer(connection)
        const pending = oauth.start({ kind: 'composio', targetId: id, issuer: origin, resource: account.toolkit })
        const callback = new URL(pending.redirectUri)
        callback.searchParams.set('state', pending.state)
        callback.searchParams.set('binding', pending.challenge)
        callback.searchParams.set('iss', origin)
        callback.searchParams.set('resource', account.toolkit)
        const authorize = beforeSend(account, connection, true)
        const accountAlias = managedConnection(connection) ? 'hachimi_' + pending.state : undefined
        const link = accountAlias
          ? await managed!.connect(account.toolkit, callback.href, accountAlias, authorize)
          : await client.connect(account.toolkit, id, callback.href, authorize)
        check(account, connection, true)
        const safe = withRedactor(vault, (redact) =>
          [link.connectedAccountId ?? '', link.authConfigId ?? '', link.authorizeUrl].every((value) => redact(value) === value))
        if (!safe) throw new BrokerError(502, 'apps_composio_upstream_failed')
        pending.save({ connectedAccountId: link.connectedAccountId, authConfigId: link.authConfigId, accountAlias,
          revision: account.revision, keyId: connection.credential.recordId })
        return { authorizeUrl: link.authorizeUrl, state: pending.state, expiresAtMs: pending.expiresAtMs }
      }

      const custom = activeProject()
      return custom ? start(custom) : useInstallation(start)
    },
    prepareRedeem(entry: OauthTransaction, callback: URLSearchParams) {
      requireSetup()
      const current = activeProject() ?? installation?.current()
      const account = get(entry.target_id)
      const binding = bindingSchema.parse(JSON.parse(entry.metadata))
      const returned = appToolNameSchema.safeParse(callback.get('connected_account_id') ?? callback.get('connectedAccountId'))
      const boundAccount = binding.connectedAccountId ? returned.data === binding.connectedAccountId
        : Boolean(current && managedConnection(current) && binding.accountAlias)
      if (!current || entry.issuer !== issuer(current) || entry.resource !== account.toolkit || binding.revision !== account.revision
        || binding.keyId !== current.credential.recordId || callback.get('binding') !== binding.challenge
        || callback.get('iss') !== entry.issuer || callback.get('resource') !== account.toolkit
        || !returned.success || !boundAccount || callback.get('status') !== 'success' || callback.has('error') || ready(account)) {
        throw new BrokerError(400, 'apps_oauth_callback_invalid')
      }
      return async () => {
        const authorize = beforeSend(account, current, true)
        const managedAccount = managedConnection(current)
        const connectedId = returned.data
        const verified = managedAccount
          ? (await managed!.accounts(authorize)).some((item) => item.id === connectedId && item.toolkit === account.toolkit
            && item.status === 'ACTIVE' && !item.isDisabled && (binding.connectedAccountId || item.alias === binding.accountAlias))
          : await client.confirm(connectedId, authorize).then((result) => result.id === connectedId && result.user_id === account.id
            && result.toolkit.slug === account.toolkit && result.auth_config.id === binding.authConfigId)
        check(account, current, true)
        if (!verified) throw new BrokerError(400, 'apps_oauth_callback_invalid')
        const tools = await fetchTools(account, current, connectedId, true)
        if ([...accounts.values()].some((value) => value.connectedAccountId === connectedId
            && value.keyRecordId === current.credential.recordId)) throw new BrokerError(400, 'apps_oauth_callback_invalid')
        save({ ...account, tools, provider: managedAccount ? 'managed' : undefined, connectedAccountId: connectedId,
          keyRecordId: current.credential.recordId, status: 'ready', revision: account.revision + 1 })
      }
    },
    sync,
    grant: (id: string, input: AppGrants) => prepareGrant(id, input).run(),
    async disconnect(id: string) {
      const account = get(id)
      const connection = accountConnection(account)
      const connectedId = account.connectedAccountId
      if (!connection || !connectedId || !ready(account, connection) || vault.status().status !== 'ready') return reset(account)
      if (managedConnection(connection)) {
        disconnecting.set(id, (disconnecting.get(id) ?? 0) + 1)
        try {
          ambientChanged?.()
          await managed!.disconnect(connectedId, beforeSend(account, connection))
          const latest = get(id)
          return latest.connectedAccountId === connectedId && latest.keyRecordId === account.keyRecordId ? reset(latest) : view(latest)
        } finally {
          const pending = disconnecting.get(id) ?? 1
          if (pending === 1) disconnecting.delete(id)
          else disconnecting.set(id, pending - 1)
          ambientChanged?.()
        }
      }
      const result = reset(account)
      await client.disconnect(connectedId, () => headers(connection))
      return result
    },
  }
}
