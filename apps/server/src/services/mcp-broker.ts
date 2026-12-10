import { workerMemoryToolEnabled } from '../db/memory-tool.ts'
import { dispatchMemory, mountMemory } from './broker-memory.ts'
import { writeToolMemory } from './memory-tool.ts'
import type { MemoryOrigin } from './memory-tool.ts'
import { cleanValue, withRedactor } from './connector-redaction.ts'
import { brokerConnectorCall } from './broker-connector-call.ts'
import type { McpServer } from '@agentclientprotocol/sdk'
import type { TurnV2 } from '@hachimi/protocol'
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
import { defaultBrokerToolBudget, measureToolBudget } from './broker-tool-budget.ts'
import { connectorServerName, brokerToolSchema, canonicalJson, formatMcpCapabilitySignature, hash, toolCapabilityMap } from './broker-tools.ts'
import type { BrokerTool, McpCapabilitySignature, RegisteredTool } from './broker-tools.ts'
import type { ConnectorRuntime } from './connector-runtime.ts'
import type { GatewayEvents } from './gateway-events.ts'
import type { PermissionCoordinator } from './permission-coordinator.ts'
import type { TurnProgress } from './turn-progress.ts'

type BrokerOptions = {
  db: ReturnType<typeof openDatabase>; runEpoch: string; events: GatewayEvents; permissions: PermissionCoordinator; vault: VaultStore
  onMemoryChanged?: (origin: MemoryOrigin) => void; memoryCredentials?: readonly string[]
  port?: number; idleMs?: number; permissionLifetimeMs?: number; routinePermissionLifetimeMs?: number; outbound?: OutboundHttp; restoredBackup?: string
}

export type WorkerBrokerAccess = readonly { accountId: string; grantedTools: readonly string[] }[]

const accountInput = z.strictObject({
  id: vaultIdentifier, connectionId: vaultIdentifier, label: z.string().min(1).max(160).regex(/^[^\u0000-\u001f\u007f]+$/u),
  endpoint: z.string().max(2048),
})
const protocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26']

export async function createMcpBroker(ctx: BrokerOptions) {
  const { db, permissions, vault } = ctx
  const outbound = ctx.outbound ?? createOutboundHttp()
  const connectors = new Map<string, ConnectorRuntime>()
  let workbenchTools: WorkbenchTools | undefined
  const catalog = new Map<string, Map<string, RegisteredTool>>()
  const grants = createBrokerGrants((binding, task) => {
    if (task.runEpoch !== ctx.runEpoch || binding.turnId !== task.id || binding.runEpoch !== task.runEpoch || binding.executionGeneration !== task.generation
      || !brokerTurnIsLive(db, task)) return false
    if ('memory' in binding) return true
    if ('recall' in binding) return recallEnabled(db, task) && binding.sessionId === task.sessionId
      && binding.watermarkSeq === task.inputWatermarkSeq
    if ('handback' in binding) return handbackEnabled(db, task)
    if ('tools' in binding) return task.source === 'worker'
    if ('acquire' in binding) return task.source === 'worker'
    const account = getBrokerAccount(db, binding.connectedAccountId)
    return account?.status === 'connected' && account.connection_id === binding.connectionId
      && account.credential_version === binding.credentialVersion
  }, ctx.idleMs)

  const { invoke, requireVault } = brokerConnectorCall(ctx, outbound, grants.valid, connectors, catalog)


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
    if ('memory' in grant.binding) return dispatchMemory(ctx, grant, message)
    if ('recall' in grant.binding) return dispatchRecall(db, vault, grant.binding, message)
    if ('handback' in grant.binding) return dispatchHandback(db, grants, grant, grant.binding, message)
    if ('tools' in grant.binding) return dispatchWorkbench(grant, grant.binding, message, grants.valid, permissions)
    if ('acquire' in grant.binding) return dispatchDesktop(grant, grant.binding, message, grants.valid, db, vault, ctx.events)
    if (method === 'tools/list') {
      requireVault()
      const { connectedAccountId, grantedTools } = grant.binding
      const account = getBrokerAccount(db, connectedAccountId)
      const tools = catalog.get(connectedAccountId)
      return withRedactor(vault, (redact) => {
        const prefix = account?.label ? `[${account.label}] ` : ''
        return {
          tools: grantedTools.flatMap((name) => {
            const tool = tools!.get(name)!
            const safeName = redact(tool.name)
            if (safeName !== tool.name) return []
            const composed = prefix && !tool.description.startsWith(prefix) ? prefix + tool.description : tool.description
            const description = redact(composed)
            const cleanedSchema = cleanValue(tool.inputSchema, redact)
            const inputSchema = cleanedSchema && typeof cleanedSchema === 'object' && !Array.isArray(cleanedSchema)
              ? { ...cleanedSchema, type: 'object' as const }
              : { type: 'object' as const }
            const cleanedAnnotations = tool.annotations ? cleanValue(tool.annotations, redact) : undefined
            const annotations = cleanedAnnotations && typeof cleanedAnnotations === 'object' && !Array.isArray(cleanedAnnotations)
              ? cleanedAnnotations
              : undefined
            return [{ name: safeName, description, inputSchema, ...(annotations && { annotations }) }]
          }),
        }
      })
    }
    if (method === 'tools/call') return invoke(grant, params)
    throw new BrokerError(400, 'broker_method_unknown')
  }

  function invalidate(cause: Parameters<typeof invalidateBrokerState>[1], restoreIdentity?: string) {
    const updated = invalidateBrokerState(db, cause, Date.now(), restoreIdentity)
    grants.revokeAll()
    connectors.clear()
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
    return requested
      .map(({ accountId, grantedTools }) => {
        const account = getBrokerAccount(db, accountId)
        const tools = catalog.get(accountId)
        if (!account || account.status !== 'connected' || !tools || !grantedTools.length
          || new Set(grantedTools).size !== grantedTools.length || grantedTools.some((name) => !tools.has(name))) {
          throw new BrokerError(403, 'broker_account_unavailable')
        }
        const sortedTools = [...grantedTools].sort((a, b) => a < b ? -1 : a > b ? 1 : 0)
        return { account, grantedTools: sortedTools }
      })
      .sort((a, b) => a.account.id < b.account.id ? -1 : a.account.id > b.account.id ? 1 : 0)
  }

  function resolveConnectorCapabilities(requested: WorkerBrokerAccess) {
    const accounts = resolveAccounts(requested)
    const capabilities: McpCapabilitySignature['connectors'] = Object.fromEntries(
      accounts.map(({ account, grantedTools }) => [account.id, {
        connectionId: account.connection_id,
        credentialVersion: account.credential_version,
        tools: toolCapabilityMap(grantedTools.map((name) => catalog.get(account.id)!.get(name)!)),
      }]),
    )
    const serverNames = Object.fromEntries(accounts.map(({ account }) => [connectorServerName(account.id), account.id]))
    if (Object.keys(serverNames).length !== accounts.length) throw new BrokerError(409, 'connector_server_name_conflict')
    return { accounts, capabilities, serverNames }
  }

  return {
    url: listener.url,
    setWorkbenchTools(tools: WorkbenchTools) { workbenchTools = tools },
    workbenchDefinitions(task: TurnV2) {
      return task.source === 'worker' && workbenchTools ? [...workbenchTools.values()].map(({ definition }) => definition) : []
    },
    mountWorkbench(task: TurnV2, progress: TurnProgress, signal: AbortSignal, _index: number, onExternalCall: () => void) {
      if (!workbenchTools || task.source !== 'worker') return
      const grant = grants.issue({
        turnId: task.id, runEpoch: task.runEpoch, executionGeneration: task.generation, tools: new Map(workbenchTools),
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
    connectorBudget(tools: RegisteredTool[]) { return measureToolBudget(tools, defaultBrokerToolBudget) },
    publishConnector(connector: ConnectorRuntime, options?: { preserveCompatibleGrants?: boolean }) {
      const { id, label, connectionId, endpoint, tools } = connector
      const byName = toolCatalog(tools.map(({ outputFields: _, ...definition }) => definition))
      if (options?.preserveCompatibleGrants === true) {
        const prev = connectors.get(id)
        const prevCatalog = catalog.get(id)
        const account = getBrokerAccount(db, id)
        if (prev && prevCatalog && account?.status === 'connected'
          && prev.connectionId === connectionId && prev.endpoint === endpoint
          && prev.targetAccountId === connector.targetAccountId) {
          const prevOutputFields = new Map(prev.tools.map((tool) => [tool.name, tool.outputFields]))
          const nextOutputFields = new Map(tools.map((tool) => [tool.name, tool.outputFields]))
          const affected = new Set<string>()
          for (const [name, prevTool] of prevCatalog) {
            const nextTool = byName.get(name)
            if (!nextTool || canonicalJson(prevTool) !== canonicalJson(nextTool)
              || canonicalJson(prevOutputFields.get(name) ?? null) !== canonicalJson(nextOutputFields.get(name) ?? null)) {
              affected.add(name)
            }
          }
          if (affected.size > 0) grants.revokeAccountTools(id, affected)
        } else {
          grants.revokeAll(id)
        }
      } else {
        grants.revokeAll(id)
      }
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
    },
    connectorCapabilities(requested: WorkerBrokerAccess) {
      return resolveConnectorCapabilities(requested)
    },
    mount(task: TurnV2, requested: WorkerBrokerAccess, progress: TurnProgress, parent: AbortSignal, onExternalCall?: () => void) {
      const { accounts, capabilities, serverNames } = resolveConnectorCapabilities(requested)
      const lifetime = new AbortController()
      const signal = AbortSignal.any([parent, lifetime.signal])
      const servers: McpServer[] = []
      const connectorTools: string[][] = []
      const issued: ReturnType<typeof grants.issue>[] = []
      try {
        for (const { account, grantedTools } of accounts) {
          const grant = grants.issue({
            runEpoch: task.runEpoch, turnId: task.id, executionGeneration: task.generation, connectionId: account.connection_id,
            connectedAccountId: account.id, credentialVersion: account.credential_version, grantedTools,
          }, task, progress, signal, onExternalCall)
          servers.push({ type: 'http', name: connectorServerName(account.id), url: listener.url,
            headers: [{ name: 'Authorization', value: 'Bearer ' + grant.token }] })
          issued.push(grant)
          connectorTools.push(grantedTools)
        }
      } catch (error) {
        lifetime.abort()
        throw error
      }
      const signature = formatMcpCapabilitySignature({ v: 2, connectors: capabilities, serverNames })
      return { servers, connectorTools, signature, capabilities, serverNames,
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
