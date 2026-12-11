import { randomUUID } from 'node:crypto'
import { appHttpsUrlSchema, appToolNameSchema, composioAccountSchema, composioKeySchema, composioToolkitSchema } from '@hachimi/protocol'
import type { AppGrants, ComposioAccountCreate } from '@hachimi/protocol'
import { z } from 'zod'
import { vaultState } from '../db/broker.ts'
import { deleteAppRecord, getAppSetting, listAppRecords, saveAppRecord, saveAppSetting } from '../db/apps.ts'
import type { OauthTransaction } from '../db/oauth-transactions.ts'
import { bindAmbientComposio } from './ambient-composio.ts'
import type { ConnectorContext } from './apps-context.ts'
import type { TurnScopeMatch } from './broker-grants.ts'
import { BrokerError } from './broker-http.ts'
import { canonicalJson } from './broker-tools.ts'
import { currentWorkbenchTurnScope } from './broker-workbench.ts'
import { createComposioBrokerClient } from './composio-broker-client.ts'
import { createComposioInstallation } from './composio-installation.ts'
import type { ComposioInstallation } from './composio-installation.ts'
import { createComposioClient, firstToolkit } from './composio-client.ts'
import { connectorCredentialSchema } from './connector-credentials.ts'
import { withRedactor } from './connector-redaction.ts'
import type { ConnectorRuntime } from './connector-runtime.ts'
import { brokerDefinition, changeGrants, storedToolSchema, syncConnectorTools, toolView } from './connector-tools.ts'
import type { StoredTool } from './connector-tools.ts'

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

export function createComposioApps(ctx: ConnectorContext, base?: string, brokerUrl?: string, registrationToken?: string,
  changed?: () => void, now = Date.now) {
  const { db, vault, broker, outbound, oauth, credentials, registry } = ctx
  const client = createComposioClient(outbound, base)
  const managed = brokerUrl ? createComposioBrokerClient(brokerUrl, outbound, registrationToken) : undefined
  const installation = managed && createComposioInstallation(ctx, managed, retireInstallation)
  const accounts = new Map(listAppRecords(db, 'composio').map((value) => {
    const account = accountSchema.parse(value)
    return [account.id, account] as const
  }))
  let project = keySchema.optional().parse(getAppSetting(db, keySetting))
  let generation = 0
  let catalogGeneration = 0
  let refreshSeq = 0
  let verifiedAt: number | undefined
  let retryAt = 0
  let refreshing: Promise<unknown> | undefined
  const catalogSeq = new Map<string, number>()
  const catalogCache = new Map<string, { value: { toolkits: z.infer<typeof composioToolkitSchema>[] }; at: number; retryAt: number }>()
  const catalogPending = new Map<string, Promise<unknown>>()

  function invalidateAccounts(notify = true) {
    generation += 1
    verifiedAt = undefined
    retryAt = 0
    if (notify) changed?.()
  }

  function invalidateAll(notify = true) {
    catalogGeneration += 1
    catalogCache.clear()
    invalidateAccounts(notify)
  }

  function snapshot() {
    const entry = installation?.current()
    return { generation, catalogGeneration, epoch: vaultState(db).epoch, issuer: entry?.issuer, installationId: entry?.installationId,
      recordId: entry?.credential.recordId }
  }

  function isCurrent(value: ReturnType<typeof snapshot>) {
    try {
      const current = snapshot()
      return vault.status().status === 'ready' && value.generation === current.generation && value.epoch === current.epoch
        && value.issuer === current.issuer && value.installationId === current.installationId && value.recordId === current.recordId
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ERR_INVALID_STATE') return false
      throw error
    }
  }

  function isCatalogCurrent(value: ReturnType<typeof snapshot>) {
    const current = snapshot()
    return vault.status().status === 'ready' && value.catalogGeneration === current.catalogGeneration && value.epoch === current.epoch
      && value.issuer === current.issuer && value.installationId === current.installationId && value.recordId === current.recordId
  }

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
  const syncing = new Map<string, { account: Account; connection: Connection; epoch: number; promise: Promise<Account> }>()

  function ambientAccounts() {
    if (vault.status().status !== 'ready') return []
    return [...accounts.values()].flatMap((account) => {
      const connection = accountConnection(account)
      if (!connection || !account.connectedAccountId || !ready(account, connection) || disconnecting.has(account.id)) return []
      const accountId = account.id
      const connectedAccountId = account.connectedAccountId
      const authorize = () => {
        if (disconnecting.has(accountId)) throw new BrokerError(409, 'apps_connection_changed')
        const live = accounts.get(accountId)
        if (!live || accountConnection(live) !== connection || !ready(live, connection)
          || live.connectedAccountId !== connectedAccountId) {
          throw new BrokerError(409, 'apps_connection_changed')
        }
        return headers(connection)
      }
      const execute = managedConnection(connection)
        ? (name: string, version: string, args: unknown, signal: AbortSignal, fence: () => void) =>
          executeManaged(name, connectedAccountId, version, args, signal, () => { fence(); return authorize() })
        : (name: string, version: string, args: unknown, signal: AbortSignal, fence: () => void) =>
          client.execute(name, connectedAccountId, accountId, version, args, signal, () => { fence(); return authorize() })
      const resolveLive = (name: string, expectedIdentity: string) => {
        if (vault.status().status !== 'ready' || disconnecting.has(accountId)) return undefined
        const live = accounts.get(accountId)
        if (!live || accountConnection(live) !== connection || !ready(live, connection)
          || live.connectedAccountId !== connectedAccountId) return undefined
        const tool = live.tools.find((candidate) => candidate.name === name)
        if (!tool || tool.classifiedAccess !== 'read' || tool.access !== 'read') return undefined
        if (!tool.version || !/^(?:latest|\d{8}_\d{2})$/u.test(tool.version)) return undefined
        const identity = tool.ambientIdentity ?? (tool.version + ':' + tool.definitionHash)
        return identity === expectedIdentity ? tool.version : undefined
      }
      const syncOnDrift = async () => {
        await syncAccount(accountId, { preserveCompatibleGrants: true })
      }
      const binding = bindAmbientComposio({ ...account, connectedAccountId }, execute, { resolveLive, syncOnDrift })
      return binding ? [binding] : []
    })
  }

  async function executeManaged(...args: Parameters<NonNullable<typeof managed>['execute']>) {
    const before = snapshot()
    const result = await managed!.execute(...args)
    if (isCurrent(before) && !result.ok && 'errorCode' in result && ['unauthorized', 'account_not_found', 'account_not_active'].includes(result.errorCode ?? '')) {
      generation += 1
      verifiedAt = undefined
      retryAt = 0
      refreshing = undefined
      void api.refresh().catch(() => undefined)
    }
    return result
  }

  function isToolContractCompatible(prior: StoredTool, next: StoredTool) {
    const expectedLegacyIdentity = prior.ambientIdentity ?? (prior.version ? prior.version + ':' + prior.definitionHash : undefined)
    return Boolean(
      (prior.schemaHash !== undefined
        ? next.schemaHash === prior.schemaHash
        : next.inputSchemaHash === prior.inputSchemaHash && expectedLegacyIdentity !== undefined && next.ambientIdentity === expectedLegacyIdentity)
      && next.classifiedAccess === prior.classifiedAccess
      && next.access === prior.access
      && canonicalJson(next.outputFields) === canonicalJson(prior.outputFields),
    )
  }

  function buildConnector(account: Account): ConnectorRuntime | undefined {
    const key = accountConnection(account)
    const { connectedAccountId, id, label, tools } = account
    if (!key || !connectedAccountId || !ready(account, key)) return undefined
    const granted = tools.filter(({ granted }) => granted)
    const publishedTools = new Map(granted.map((tool) => [tool.name, tool]))
    const startEpoch = vaultState(db).epoch
    return {
      id, connectionId: connectedAccountId, targetAccountId: connectedAccountId, label, endpoint: issuer(key),
      ...(managedConnection(key) ? { displayDestination: '' } : {}),
      credentials: () => headers(key),
      tools: granted.map((tool) => ({ ...brokerDefinition(tool), outputFields: tool.outputFields })),
      preflight: async (name, _args, signal, beforeSend) => {
        const triedTool = publishedTools.get(name)
        if (!triedTool) {
          return { ok: false, error: 'HTTP 404: tool_not_found', rejectedBeforeExecution: true }
        }
        const remotePreflight = managedConnection(key)
          ? await managed!.preflight(name, connectedAccountId, signal, beforeSend)
          : await client.preflight(name, account.toolkit, signal, beforeSend)
        if (!remotePreflight.ok) {
          if (remotePreflight.preflightRejection === 'tool_not_found' && !signal.aborted) {
            await syncAccount(id, { preserveCompatibleGrants: true }).catch(() => undefined)
          }
          return { ok: false, error: remotePreflight.error, rejectedBeforeExecution: true }
        }
        if (remotePreflight.unsupported) {
          return { ok: true, resolvedVersion: triedTool.version ?? 'latest' }
        }
        if (signal.aborted || vault.status().status !== 'ready' || vaultState(db).epoch !== startEpoch || disconnecting.has(id)) {
          return { ok: false, error: 'apps_connection_changed', rejectedBeforeExecution: true }
        }
        const live = accounts.get(id)
        if (!live || accountConnection(live) !== key || !ready(live, key) || live.connectedAccountId !== connectedAccountId) {
          return { ok: false, error: 'apps_connection_changed', rejectedBeforeExecution: true }
        }
        const [candidate] = withRedactor(vault, (redact) =>
          syncConnectorTools([remotePreflight.tool], [triedTool], redact, account.toolkit))
        const contractCompatible = Boolean(candidate && isToolContractCompatible(triedTool, candidate))
        const remoteVersion = candidate?.version ?? remotePreflight.tool.version
        const triedVersion = triedTool.version ?? 'latest'
        if (contractCompatible && remoteVersion === triedVersion) {
          return { ok: true, resolvedVersion: remoteVersion }
        }
        const validBump = Boolean(
          contractCompatible
          && remoteVersion
          && /^\d{8}_\d{2}$/u.test(remoteVersion)
          && remoteVersion !== triedVersion,
        )
        if (!validBump) {
          await syncAccount(id, { preserveCompatibleGrants: true }).catch(() => undefined)
          const error = !candidate || !isToolContractCompatible(triedTool, candidate)
            ? `tool_schema_changed: ${name}`
            : 'HTTP 409: tool_version_changed'
          return { ok: false, error, rejectedBeforeExecution: true }
        }
        const liveTool = live.tools.find((tool) => tool.name === name)
        if (live === account || (liveTool && (liveTool.version ?? 'latest') === triedVersion)) {
          await syncAccount(id, { preserveCompatibleGrants: true }).catch(() => undefined)
        }
        const latest = accounts.get(id)
        const nextTool = latest?.tools.find((tool) => tool.name === name)
        const stillEligible = Boolean(
          !signal.aborted
          && vault.status().status === 'ready'
          && vaultState(db).epoch === startEpoch
          && !disconnecting.has(id)
          && latest && accountConnection(latest) === key && ready(latest, key) && latest.connectedAccountId === connectedAccountId
          && nextTool?.granted === true
          && nextTool.version === remoteVersion
          && isToolContractCompatible(triedTool, nextTool),
        )
        if (!stillEligible) {
          return { ok: false, error: 'HTTP 409: tool_version_changed', rejectedBeforeExecution: true }
        }
        return { ok: true, resolvedVersion: remoteVersion }
      },
      execute: async (name, args, signal, beforeSend, resolvedVersion) => {
        const triedTool = publishedTools.get(name)
        const triedVersion = resolvedVersion ?? triedTool?.version ?? 'latest'
        if (!managedConnection(key)) {
          return client.execute(name, connectedAccountId, id, triedVersion, args, signal, beforeSend)
        }
        const first = await executeManaged(name, connectedAccountId, triedVersion, args, signal, beforeSend)
        if (first.ok) return first
        if (first.preflightRejection === 'tool_not_found') {
          if (!signal.aborted) {
            await syncAccount(id, { preserveCompatibleGrants: true }).catch(() => undefined)
          }
          return { ok: false, error: first.error, rejectedBeforeExecution: true }
        }
        if (first.preflightRejection !== 'tool_version_changed') return first
        if (signal.aborted || !triedTool) {
          return { ok: false, error: first.error, rejectedBeforeExecution: true }
        }
        const live = accounts.get(id)
        const liveReady = Boolean(
          vault.status().status === 'ready' && vaultState(db).epoch === startEpoch && !disconnecting.has(id)
          && live && accountConnection(live) === key && ready(live, key) && live.connectedAccountId === connectedAccountId,
        )
        if (!liveReady) {
          return { ok: false, error: first.error, rejectedBeforeExecution: true }
        }
        const liveTool = live?.tools.find((tool) => tool.name === name)
        if (live === account || (liveTool && (liveTool.version ?? 'latest') === triedVersion)) {
          try {
            await syncAccount(id, { preserveCompatibleGrants: true })
          } catch {
            return { ok: false, error: first.error, rejectedBeforeExecution: true }
          }
        }
        const latest = accounts.get(id)
        const nextTool = latest?.tools.find((tool) => tool.name === name)
        const contractUnchanged = Boolean(nextTool && isToolContractCompatible(triedTool, nextTool))
        const retryEligible = Boolean(
          !signal.aborted
          && vault.status().status === 'ready'
          && vaultState(db).epoch === startEpoch
          && !disconnecting.has(id)
          && latest
          && accountConnection(latest) === key
          && ready(latest, key)
          && latest.connectedAccountId === connectedAccountId
          && nextTool?.granted === true
          && nextTool.version
          && /^\d{8}_\d{2}$/u.test(nextTool.version)
          && nextTool.version !== triedVersion
          && contractUnchanged,
        )
        if (!retryEligible || !nextTool?.version) {
          return { ok: false, error: first.error, rejectedBeforeExecution: true }
        }
        let retrySent = false
        try {
          const retry = await executeManaged(name, connectedAccountId, nextTool.version, args, signal, (isToolCall) => {
            const resultHeaders = beforeSend(isToolCall)
            retrySent = true
            return resultHeaders
          })
          if (retry.ok) return { ok: true, data: retry.data }
          if (!retrySent || retry.preflightRejection) {
            return { ok: false, error: retry.error, rejectedBeforeExecution: true }
          }
          return { ok: false, error: retry.error }
        } catch (error) {
          if (!retrySent) {
            return { ok: false, error: first.error, rejectedBeforeExecution: true }
          }
          throw error
        }
      },
    }
  }

  function publish(account: Account, options?: { preserveCompatibleGrants?: boolean; expandForTurn?: TurnScopeMatch; expandedTools?: ReadonlySet<string> }) {
    const connector = buildConnector(account)
    if (!connector) return broker.disconnectAccount(account.id)
    broker.publishConnector(connector, options)
  }

  function save(account: Account, options?: { preserveCompatibleGrants?: boolean; expandForTurn?: TurnScopeMatch; expandedTools?: ReadonlySet<string> }) {
    const connector = buildConnector(account)
    store(account)
    if (!connector) broker.disconnectAccount(account.id)
    else broker.publishConnector(connector, options)
    invalidateAccounts()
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
    invalidateAll()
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

  async function syncAccount(id: string, options?: { preserveCompatibleGrants?: boolean }) {
    if (disconnecting.has(id)) throw new BrokerError(409, 'apps_connection_changed')
    const account = get(id)
    const { connection, connectedId } = requireConnected(account)
    const startEpoch = vaultState(db).epoch
    const existing = syncing.get(id)
    if (existing && existing.account === account && existing.connection === connection && existing.epoch === startEpoch) {
      return existing.promise
    }
    const entry: { account: Account; connection: Connection; epoch: number; promise: Promise<Account> } = {
      account, connection, epoch: startEpoch,
      promise: undefined as unknown as Promise<Account>,
    }
    const promise = (async () => {
      const nextTools = await fetchTools(account, connection, connectedId)
      if (disconnecting.has(id) || vault.status().status !== 'ready' || vaultState(db).epoch !== startEpoch) {
        throw new BrokerError(409, 'apps_connection_changed')
      }
      check(account, connection)
      if (canonicalJson(JSON.parse(JSON.stringify(nextTools))) === canonicalJson(JSON.parse(JSON.stringify(account.tools)))) {
        return account
      }
      const saved: Account = { ...account, tools: nextTools, revision: account.revision + 1 }
      save(saved, { preserveCompatibleGrants: options?.preserveCompatibleGrants ?? true })
      return saved
    })()
    entry.promise = promise
    syncing.set(id, entry)
    try {
      return await promise
    } finally {
      if (syncing.get(id) === entry) syncing.delete(id)
    }
  }

  async function sync(id: string) {
    return view(await syncAccount(id, { preserveCompatibleGrants: true }))
  }

  function prepareGrant(id: string, input: AppGrants) {
    const initiatorTurn = currentWorkbenchTurnScope()
    const requestedExpanded = new Set(input.tools.filter((tool) => tool.granted).map((tool) => tool.name))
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
        const expandForTurn = initiatorTurn ?? currentWorkbenchTurnScope()
        return save({ ...account, tools, revision: account.revision + 1 }, {
          preserveCompatibleGrants: true,
          ...(expandForTurn && { expandForTurn, expandedTools: requestedExpanded }),
        })
      },
    }
  }

  const api = {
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
    async refresh(force = false) {
      vault.assertReady()
      async function reconcile() {
        const seq = ++refreshSeq
        const current = installation?.existing()
        const before = snapshot()
        const linked = [...accounts.values()].filter((account) => account.provider === 'managed' && ready(account))
        if (current && linked.length) {
          let remote: Awaited<ReturnType<NonNullable<typeof managed>['accounts']>>
          try { remote = await managed!.accounts(() => headers(current)) }
          catch (error) {
            if (seq === refreshSeq && isCurrent(before) && installationRejected(error)) installation!.forget(current)
            throw error
          }
          if (seq !== refreshSeq || !isCurrent(before)) return list()
          for (const account of linked) {
            if (accounts.get(account.id) === account && !remote.some((item) => item.id === account.connectedAccountId
                && item.toolkit === account.toolkit && item.status === 'ACTIVE' && !item.isDisabled)) reset(account)
          }
        }
        if (seq === refreshSeq && vault.status().status === 'ready') verifiedAt = now()
        return list()
      }
      if (force) return reconcile()
      const current = installation?.existing()
      const hasLinked = [...accounts.values()].some((account) => account.provider === 'managed' && ready(account))
      if (!current || !hasLinked) return list()
      if ((verifiedAt === undefined || now() - verifiedAt >= 3_600_000) && now() >= retryAt && !refreshing) {
        const before = snapshot()
        const request = reconcile()
        const seq = refreshSeq
        const pending = request.catch(() => { if (seq === refreshSeq && isCurrent(before)) retryAt = now() + 60_000 })
        refreshing = pending
        void pending.finally(() => { if (refreshing === pending) refreshing = undefined })
      }
      return list()
    },
    async catalog(rawQuery: string, force = false) {
      vault.assertReady()
      if (!managed || activeProject()) return { toolkits: [] }
      const query = rawQuery.trim()
      const cached = catalogCache.get(query)
      if (cached) { catalogCache.delete(query); catalogCache.set(query, cached) }
      async function load() {
        const seq = (catalogSeq.get(query) ?? 0) + 1
        catalogSeq.set(query, seq)
        let initialCatalogGeneration = catalogGeneration
        const initialEpoch = vaultState(db).epoch
        let entry = await installation!.ensure()
        let before = snapshot()
        let items: Awaited<ReturnType<NonNullable<typeof managed>['catalog']>>
        try { items = await managed!.catalog(query, () => headers(entry)) }
        catch (error) {
          if (!installationRejected(error) || catalogSeq.get(query) !== seq || !isCatalogCurrent(before)) throw error
          installation!.forget(entry)
          initialCatalogGeneration = catalogGeneration
          entry = await installation!.ensure()
          before = snapshot()
          items = await managed!.catalog(query, () => headers(entry))
        }
        const result = withRedactor(vault, (redact) => ({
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
        if (catalogSeq.get(query) === seq && catalogGeneration === initialCatalogGeneration && vaultState(db).epoch === initialEpoch && isCatalogCurrent(before)) {
          catalogCache.delete(query)
          catalogCache.set(query, { value: result, at: now(), retryAt: 0 })
          if (catalogCache.size > 32) catalogCache.delete(catalogCache.keys().next().value!)
          if (cached && JSON.stringify(cached.value) !== JSON.stringify(result)) changed?.()
        }
        return result
      }
      if (force || !cached) return load()
      if (now() - cached.at >= 3_600_000 && now() >= cached.retryAt && !catalogPending.has(query)) {
        const pending = load().catch(() => { cached.retryAt = now() + 60_000 })
        catalogPending.set(query, pending)
        void pending.finally(() => { if (catalogPending.get(query) === pending) catalogPending.delete(query) })
      }
      return cached.value
    },
    setKey(key: string) {
      vault.assertReady()
      if (!composioKeySchema.safeParse({ key }).success) throw new BrokerError(400, 'apps_composio_key_invalid')
      const prior = project
      const credential = credentials.write(keySetting, client.issuer, key)
      const current = { credential, last4: key.slice(-4), unlocked: true, epoch: vaultState(db).epoch }
      saveAppSetting(db, keySetting, current)
      project = current
      invalidateAll()
      resetCustomAccounts()
      credentials.remove(prior?.credential)
    },
    deleteKey() {
      vault.assertReady()
      const prior = project
      if (!prior) return
      saveAppSetting(db, keySetting, undefined)
      project = undefined
      invalidateAll()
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
        invalidateAccounts(false)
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
      vault.assertReady()
      invalidateAccounts(false)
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
    removeDraft(id: string) {
      vault.assertReady()
      const account = get(id)
      if (account.status !== 'draft' || account.connectedAccountId || disconnecting.has(id)) {
        throw new BrokerError(409, 'apps_composio_draft_required')
      }
      deleteAppRecord(db, 'composio', id)
      invalidate(account)
      accounts.delete(id)
      invalidateAccounts()
      ambientChanged?.()
    },
  }
  return api
}
