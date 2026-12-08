import { workerMemoryToolEnabled } from '../db/memory-tool.ts'
import { dispatchMemory, mountMemory } from './broker-memory.ts'
import { writeToolMemory } from './memory-tool.ts'
import type { MemoryOrigin } from './memory-tool.ts'
import { createConnectorDiscovery, discoveryDefinitions, discoveryServerName } from './broker-discovery.ts'
import { withRedactor } from './connector-redaction.ts'
import { brokerConnectorCall } from './broker-connector-call.ts'
import type { McpServer } from '@agentclientprotocol/sdk'
import type { McpToolDefinition, TurnV2 } from '@hachimi/protocol'
import { z } from 'zod'
import {
  brokerTurnIsLive, disconnectBrokerAccount, getBrokerAccount,
  invalidateBrokerState, saveBrokerAccount, vaultState,
} from '../db/broker.ts'
import type { openDatabase } from '../db/database.ts'
import { createOutboundHttp, outboundUrl } from '../security/outbound-http.ts'
import type { OutboundHttp } from '../security/outbound-http.ts'
import { vaultIdentifier } from '../security/vault-keys.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { createBrokerGrants } from './broker-grants.ts'
import { dispatchDesktop, mountDesktop } from './broker-desktop.ts'
import { DesktopMcpRpcError } from './desktop-mcp-bridge.ts'
import type { DesktopMount } from './broker-desktop.ts'
import { dispatchHandback, handbackDefinition, mountHandback } from './broker-handback.ts'
import type { HandbackContext } from './broker-handback.ts'
import { handbackEnabled } from '../db/worker-handbacks.ts'
import { dispatchRecall, mountRecall, readRecall, recallDefinition, recallEnabled } from './broker-recall.ts'
import type { RecallBoundary } from '../db/context-recall.ts'
import type { BrokerGrant } from './broker-grants.ts'
import { dispatchWorkbench } from './broker-workbench.ts'
import type { WorkbenchTools } from './workbench-tools.ts'
import { BrokerError, listenBroker } from './broker-http.ts'
import type { BrokerRpc } from './broker-http.ts'
import { defaultBrokerToolBudget, measureToolBudget, pickBrokerTools, selectBrokerTools } from './broker-tool-budget.ts'
import type { SelectToolsWithModel } from './broker-tool-budget.ts'
import { connectorServerName, brokerToolSchema, canonicalJson, formatMcpCapabilitySignature, hash, toolCapabilityMap, toolDefinition } from './broker-tools.ts'
import type { BrokerTool, McpCapabilitySignature, RegisteredTool } from './broker-tools.ts'
import type { ConnectorRuntime } from './connector-runtime.ts'
import type { GatewayEvents } from './gateway-events.ts'
import type { PermissionCoordinator } from './permission-coordinator.ts'
import type { TurnProgress } from './turn-progress.ts'

type BrokerOptions = {
  db: ReturnType<typeof openDatabase>; runEpoch: string; events: GatewayEvents; permissions: PermissionCoordinator; vault: VaultStore
  onMemoryChanged?: (origin: MemoryOrigin) => void; memoryCredentials?: readonly string[]
  port?: number; toolBudget?: number; idleMs?: number; permissionLifetimeMs?: number; routinePermissionLifetimeMs?: number; outbound?: OutboundHttp; restoredBackup?: string
}

export type WorkerBrokerAccess = readonly { accountId: string; grantedTools: readonly string[] }[]

const accountInput = z.strictObject({
  id: vaultIdentifier, connectionId: vaultIdentifier, label: z.string().min(1).max(160).regex(/^[^\u0000-\u001f\u007f]+$/u),
  endpoint: z.string().max(2048),
})
const protocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26']

type ExtraServers = readonly (readonly McpToolDefinition[])[]

export function selectWithDiscovery(extraServers: ExtraServers, reservedServers: number, select: (extras: ExtraServers) => ReturnType<typeof selectBrokerTools>) {
  const direct = select(extraServers)
  if (direct.omittedCount > 0) {
    const candidate = select([...extraServers, discoveryDefinitions])
    if (candidate.extraTools.at(-1)?.size === discoveryDefinitions.length
      && reservedServers + candidate.extraTools.filter((set) => set.size > 0).length <= 32) {
      return { ...candidate, extraTools: candidate.extraTools.slice(0, -1), discovery: true }
    }
  }
  return { ...direct, discovery: false }
}

export async function createMcpBroker(ctx: BrokerOptions) {
  const { db, permissions, vault } = ctx
  const outbound = ctx.outbound ?? createOutboundHttp()
  const toolBudget = ctx.toolBudget ?? defaultBrokerToolBudget
  if (!Number.isSafeInteger(toolBudget) || toolBudget <= 0 || toolBudget > defaultBrokerToolBudget) throw new Error('broker_tool_budget_invalid')
  const connectors = new Map<string, ConnectorRuntime>()
  let workbenchTools: WorkbenchTools | undefined
  const catalog = new Map<string, Map<string, RegisteredTool>>()
  const recent = new Map<string, Map<string, number>>()
  let useOrder = 0

  function noteUse(id: string, name: string) {
    const tools = recent.get(id) ?? new Map<string, number>()
    tools.set(name, ++useOrder)
    recent.set(id, tools)
  }
  const grants = createBrokerGrants((binding, task) => {
    if (task.runEpoch !== ctx.runEpoch || binding.turnId !== task.id || binding.runEpoch !== task.runEpoch || binding.executionGeneration !== task.generation
      || !brokerTurnIsLive(db, task)) return false
    if ('memory' in binding) return true
    if ('recall' in binding) return recallEnabled(db, task) && binding.sessionId === task.sessionId
      && binding.watermarkSeq === task.inputWatermarkSeq
    if ('handback' in binding) return handbackEnabled(db, task)
    if ('discovery' in binding) return true
    if ('tools' in binding) return task.source === 'worker'
    if ('acquire' in binding) return task.source === 'worker'
    const account = getBrokerAccount(db, binding.connectedAccountId)
    return account?.status === 'connected' && account.connection_id === binding.connectionId
      && account.credential_version === binding.credentialVersion
  }, ctx.idleMs)

  const { invoke, requireVault } = brokerConnectorCall(ctx, outbound, grants.valid, connectors, catalog, noteUse)


  async function dispatch(grant: BrokerGrant, message: BrokerRpc) {
    if (!grants.valid(grant)) throw new BrokerError(401, 'broker_grant_invalid')
    const { method, id, params } = message
    if (method === 'server/discover' && id !== undefined) throw new DesktopMcpRpcError({ code: -32601, message: 'Method not found' })
    if (method === 'initialize' && id !== undefined && grant.phase === 'issued') {
      const requested = z.object({ protocolVersion: z.string().min(1) }).safeParse(params)
      if (!requested.success) throw new BrokerError(400, 'broker_invalid_initialize')
      grant.phase = 'initialized'
      return { protocolVersion: protocolVersions.includes(requested.data.protocolVersion) ? requested.data.protocolVersion
        : protocolVersions[0], capabilities: { tools: {} }, serverInfo: { name: 'hachimi-broker', version: '1' } }
    }
    if (method === 'notifications/initialized' && id === undefined && grant.phase === 'initialized') {
      grant.phase = 'ready'
      return
    }
    if (grant.phase === 'ready' && id === undefined && method.startsWith('notifications/')) return
    if (grant.phase !== 'ready' || id === undefined) throw new BrokerError(400, 'broker_session_not_ready')
    if ('discovery' in grant.binding) return grant.binding.discovery(message)
    if ('memory' in grant.binding) return dispatchMemory(ctx, grant, message)
    if ('recall' in grant.binding) return dispatchRecall(db, vault, grant.binding, message)
    if ('handback' in grant.binding) return dispatchHandback(db, grants, grant, grant.binding, message)
    if ('tools' in grant.binding) return dispatchWorkbench(grant, grant.binding, message, grants.valid, permissions)
    if ('acquire' in grant.binding) return dispatchDesktop(grant, grant.binding, message, grants.valid, db, vault, ctx.events)
    if (method === 'tools/list') {
      const tools = catalog.get(grant.binding.connectedAccountId)
      return { tools: grant.binding.grantedTools.map((name) => toolDefinition(tools!.get(name)!)) }
    }
    if (method === 'tools/call') return invoke(grant, params)
    throw new BrokerError(400, 'broker_method_unknown')
  }

  function invalidate(cause: Parameters<typeof invalidateBrokerState>[1], restoreIdentity?: string) {
    const updated = invalidateBrokerState(db, cause, Date.now(), restoreIdentity)
    grants.revokeAll()
    connectors.clear()
    recent.clear()
    for (const permission of updated.permissions) permissions.publish(permission)
    return updated.epoch
  }

  function onBackupRestored(identity?: string) {
    return invalidate('backup_restore', identity)
  }

  if (ctx.restoredBackup !== undefined || vaultState(db).backupRestorePending) onBackupRestored(ctx.restoredBackup)
  const listener = await listenBroker(ctx.port ?? 0, grants.authenticate, (grant, message) => grants.track(grant, dispatch(grant, message)))

  function toolCatalog(tools: BrokerTool[]) {
    const checked = tools.map((tool) => brokerToolSchema.parse(JSON.parse(canonicalJson(tool))))
    const byName = new Map(checked.map((tool) => [tool.name, tool]))
    if (byName.size !== tools.length) throw new BrokerError(400, 'broker_duplicate_tools')
    return byName
  }

  function resolveAccounts(requested: WorkerBrokerAccess) {
    if (new Set(requested.map(({ accountId }) => accountId)).size !== requested.length) {
      throw new BrokerError(400, 'broker_invalid_accounts')
    }
    if (requested.length) requireVault()
    return requested.map(({ accountId, grantedTools }) => {
      const account = getBrokerAccount(db, accountId)
      const tools = catalog.get(accountId)
      if (!account || account.status !== 'connected' || !tools || !grantedTools.length
        || new Set(grantedTools).size !== grantedTools.length || grantedTools.some((name) => !tools.has(name))) {
        throw new BrokerError(403, 'broker_account_unavailable')
      }
      return { account, grantedTools, tools: grantedTools.map((name) => toolDefinition(tools.get(name)!)) }
    })
  }

  function resolveConnectorCapabilities(requested: WorkerBrokerAccess) {
    const accounts = resolveAccounts(requested)
    const capabilities: McpCapabilitySignature['connectors'] = Object.fromEntries(
      [...accounts]
        .sort((a, b) => a.account.id < b.account.id ? -1 : a.account.id > b.account.id ? 1 : 0)
        .map(({ account, grantedTools }) => [account.id, {
          connectionId: account.connection_id,
          credentialVersion: account.credential_version,
          tools: toolCapabilityMap(grantedTools.map((name) => catalog.get(account.id)!.get(name)!)),
        }]),
    )
    const serverNames = Object.fromEntries(accounts.map(({ account }) => [connectorServerName(account.id), account.id]))
    if (Object.keys(serverNames).length !== accounts.length || Object.hasOwn(serverNames, discoveryServerName)) throw new BrokerError(409, 'connector_server_name_conflict')
    return { accounts, capabilities, serverNames }
  }

  return {
    url: listener.url,
    setWorkbenchTools(tools: WorkbenchTools) { workbenchTools = tools },
    workbenchDefinitions(task: TurnV2) {
      return task.source === 'worker' && workbenchTools ? [...workbenchTools.values()].map(({ definition }) => definition) : []
    },
    mountWorkbench(task: TurnV2, progress: TurnProgress, signal: AbortSignal, _index: number, onExternalCall: () => void, names: ReadonlySet<string>) {
      if (!workbenchTools || task.source !== 'worker') return
      const grant = grants.issue({
        turnId: task.id, runEpoch: task.runEpoch, executionGeneration: task.generation, tools: new Map([...workbenchTools].filter(([name]) => names.has(name))),
      }, task, progress, signal, onExternalCall)
      const server = { type: 'http', name: 'hachimi_workbench', url: listener.url,
        headers: [{ name: 'Authorization', value: 'Bearer ' + grant.token }],
      } satisfies McpServer
      return { server, revoke() {
        grant.revoke()
        return grant.drain()
      } }
    },
    recallDefinition,
    recallEnabled(task: TurnV2) { return recallEnabled(db, task) },
    mountRecall(task: TurnV2, progress: TurnProgress, signal: AbortSignal, index: number) {
      return mountRecall(db, grants, listener.url, task, progress, signal, index)
    },
    memoryEnabled(task: TurnV2) { return workerMemoryToolEnabled(db, task) },
    mountMemory(task: TurnV2, progress: TurnProgress, signal: AbortSignal, onExternalCall: () => void) {
      return mountMemory(db, grants, listener.url, task, progress, signal, onExternalCall)
    },
    writeRouterMemory(task: TurnV2, callId: string, input: unknown) { return writeToolMemory(ctx, task, 'router', callId, input) },
    handbackDefinition,
    handbackEnabled(task: TurnV2) { return handbackEnabled(db, task) },
    mountHandback(task: TurnV2, progress: TurnProgress, signal: AbortSignal, index: number, context?: Partial<HandbackContext>) {
      return mountHandback(db, grants, listener.url, task, progress, signal, index, context)
    },
    readRecall(boundary: RecallBoundary, input: unknown, router = false) { return readRecall(db, vault, boundary, input, router) },
    connectorBudget(tools: RegisteredTool[]) { return measureToolBudget(tools, toolBudget) },
    publishConnector(connector: ConnectorRuntime) {
      const { id, label, connectionId, endpoint, tools } = connector
      const byName = toolCatalog(tools.map(({ outputFields: _, ...definition }) => definition))
      grants.revokeAll(id)
      saveBrokerAccount(db, { id, label, connectionId, endpoint, bindingHash: hash(connectionId), recordId: id, recordVersion: 0 })
      connectors.set(id, connector)
      catalog.set(id, byName)
    },
    connectorAccess(): WorkerBrokerAccess {
      if (connectors.size && vault.status().status !== 'ready') return []
      return [...connectors.values()].flatMap(({ id, tools }) =>
        tools.length ? [{ accountId: id, grantedTools: tools.map(({ name }) => name) }] : [])
    },
    connectAccount(input: z.infer<typeof accountInput>, tools: BrokerTool[], secret: Uint8Array) {
      const account = accountInput.parse(input)
      const endpoint = outboundUrl(account.endpoint)
      if (endpoint.search) throw new BrokerError(400, 'broker_account_endpoint')
      const byName = toolCatalog(tools)
      const bindingHash = hash(canonicalJson([account.id, account.connectionId, endpoint.href]))
      if (!/^[\x21-\x7e]{1,8192}$/u.test(Buffer.from(secret).toString('utf8'))) throw new BrokerError(400, 'broker_credential_invalid')
      const record = vault.write({ recordId: 'broker_' + hash(account.id), kind: 'broker_credential', bindingHash }, secret)
      grants.revokeAll(account.id)
      const { credential_version: credentialVersion } = saveBrokerAccount(db, {
        ...account, endpoint: endpoint.href, bindingHash, recordId: record.recordId, recordVersion: record.version,
      })
      catalog.set(account.id, byName)
      return { connectedAccountId: account.id, credentialVersion, record }
    },
    registerTools(id: string, tools: BrokerTool[]) {
      if (getBrokerAccount(db, id)?.status !== 'connected') throw new BrokerError(403, 'broker_account_unavailable')
      const byName = toolCatalog(tools)
      grants.revokeAll(id)
      catalog.set(id, byName)
    },
    disconnectAccount(id: string) {
      disconnectBrokerAccount(db, id)
      grants.revokeAll(id)
      catalog.delete(id)
      connectors.delete(id)
      recent.delete(id)
    },
    pickTools(requested: WorkerBrokerAccess, extraServers: ExtraServers,
      message: string, signal: AbortSignal, selectWithModel?: SelectToolsWithModel) {
      return pickBrokerTools(resolveAccounts(requested), extraServers, message, toolBudget, signal, selectWithModel)
    },
    connectorCapabilities(requested: WorkerBrokerAccess) {
      return resolveConnectorCapabilities(requested)
    },
    mount(task: TurnV2, requested: WorkerBrokerAccess, progress: TurnProgress, parent: AbortSignal, extraServers: ExtraServers = [],
      onExternalCall?: () => void, message = '', preferredTools?: ReadonlySet<string>, reservedServers = 0) {
      const { accounts, capabilities, serverNames } = resolveConnectorCapabilities(requested)
      const select = (extras: ExtraServers) => selectBrokerTools(accounts, extras, message, toolBudget,
        (id, name) => recent.get(id)?.get(name) ?? 0, preferredTools, reservedServers)
      const { selected, extraTools, budget, omittedCount, omittedToolkits, discovery } = selectWithDiscovery(extraServers, reservedServers, select)
      const lifetime = new AbortController()
      const signal = AbortSignal.any([parent, lifetime.signal])
      const servers: McpServer[] = []
      const connectorTools: string[][] = []
      const issued: ReturnType<typeof grants.issue>[] = []
      try {
        if (discovery) {
          const entries: Parameters<typeof createConnectorDiscovery>[0] = []
          const discoveryGrant = grants.issue({
            runEpoch: task.runEpoch, turnId: task.id, executionGeneration: task.generation,
            discovery: createConnectorDiscovery(entries, { valid: grants.valid, invoke, requireVault,
              redact: (use) => withRedactor(vault, use) }),
          }, task, progress, signal, onExternalCall)
          issued.push(discoveryGrant)
          for (const { account, grantedTools } of accounts) {
            const scoped = grants.issue({
              runEpoch: task.runEpoch, turnId: task.id, executionGeneration: task.generation, connectionId: account.connection_id,
              connectedAccountId: account.id, credentialVersion: account.credential_version, grantedTools,
            }, task, progress, discoveryGrant.signal, onExternalCall, { inheritIdleTimeout: true })
            for (const name of grantedTools) entries.push({
              grant: scoped.grant, accountId: account.id, accountLabel: account.label, tool: catalog.get(account.id)!.get(name)!,
            })
          }
          servers.push({ type: 'http', name: discoveryServerName, url: listener.url,
            headers: [{ name: 'Authorization', value: 'Bearer ' + discoveryGrant.token }] })
          connectorTools.push(discoveryDefinitions.map(({ name }) => name))
        }
        for (const { account, grantedTools } of accounts) {
          const names = selected.get(account.id)
          if (!names) continue
          const available = grantedTools.filter((name) => names.has(name))
          const grant = grants.issue({
            runEpoch: task.runEpoch, turnId: task.id, executionGeneration: task.generation, connectionId: account.connection_id,
            connectedAccountId: account.id, credentialVersion: account.credential_version, grantedTools: available,
          }, task, progress, signal, onExternalCall)
          servers.push({ type: 'http', name: connectorServerName(account.id), url: listener.url,
            headers: [{ name: 'Authorization', value: 'Bearer ' + grant.token }] })
          issued.push(grant)
          connectorTools.push(available)
        }
      } catch (error) {
        lifetime.abort()
        throw error
      }
      const signature = formatMcpCapabilitySignature({ v: 2, connectors: capabilities, serverNames })
      return { servers, connectorTools, extraTools,
        budget, omittedCount, omittedToolkits, discovery, signature, capabilities, serverNames,
        async revoke() {
          lifetime.abort()
          await Promise.all(issued.map((grant) => grant.drain()))
        },
      }
    },
    mountDesktop(task: TurnV2, desktop: DesktopMount, progress: TurnProgress, parent: AbortSignal, existingCount: number, onExternalCall?: () => void) {
      return mountDesktop(db, grants, listener.url, task, desktop, progress, parent, existingCount, onExternalCall)
    },
    vaultStatus() { return { ...vault.status(), epoch: vaultState(db).epoch } },
    rotateVault() { return vault.rotate() },
    resetLockedStore() { return vault.resetLockedStore(() => invalidate('key_loss')) },
    onBackupRestored,
    async close() {
      grants.revokeAll()
      await listener.close()
    },
  }
}

export type McpBroker = Awaited<ReturnType<typeof createMcpBroker>>
