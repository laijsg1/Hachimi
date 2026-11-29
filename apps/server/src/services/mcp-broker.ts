import { randomUUID } from 'node:crypto'
import type { McpServer } from '@agentclientprotocol/sdk'
import { projectTurnV1 } from '@hachimi/protocol'
import type { McpToolDefinition, TurnV2 } from '@hachimi/protocol'
import { z } from 'zod'
import {
  brokerTurnIsLive, consumeBrokerApproval, createBrokerApproval, disconnectBrokerAccount, getBrokerAccount, hasBrokerApproval,
  invalidateBrokerState, saveBrokerAccount, vaultState,
} from '../db/broker.ts'
import type { BrokerApproval } from '../db/broker.ts'
import type { openDatabase } from '../db/database.ts'
import { recordOperation } from '../db/steering.ts'
import { createOutboundHttp, outboundUrl } from '../security/outbound-http.ts'
import type { OutboundHttp } from '../security/outbound-http.ts'
import { vaultIdentifier } from '../security/vault-keys.ts'
import { VaultError } from '../security/vault-store.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { routinePermissionLifetime } from './background-approval.ts'
import { createBrokerGrants } from './broker-grants.ts'
import { dispatchDesktop, mountDesktop } from './broker-desktop.ts'
import { DesktopMcpRpcError } from './desktop-mcp-bridge.ts'
import type { DesktopMount } from './broker-desktop.ts'
import { brokerServerName, dispatchRecall, mountRecall, readRecall, recallDefinition, recallEnabled } from './broker-recall.ts'
import type { RecallBoundary } from '../db/context-recall.ts'
import type { BrokerGrant } from './broker-grants.ts'
import { dispatchWorkbench } from './broker-workbench.ts'
import type { WorkbenchTools } from './workbench-tools.ts'
import { BrokerError, listenBroker } from './broker-http.ts'
import type { BrokerRpc } from './broker-http.ts'
import { defaultBrokerToolBudget, measureToolBudget, pickBrokerTools, selectBrokerTools } from './broker-tool-budget.ts'
import type { SelectToolsWithModel } from './broker-tool-budget.ts'
import { brokerToolSchema, canonicalJson, freezeCall, hash, projectResult, toolDefinition } from './broker-tools.ts'
import type { BrokerTool, RegisteredTool } from './broker-tools.ts'
import { projectDottedFields, projectJson } from './broker-projection.ts'
import { withRedactor } from './connector-redaction.ts'
import type { ConnectorRuntime } from './connector-runtime.ts'
import type { GatewayEvents } from './gateway-events.ts'
import type { PermissionCoordinator } from './permission-coordinator.ts'
import type { TurnProgress } from './turn-progress.ts'
import { formatBrokerFailure } from './upstream-error.ts'

type BrokerOptions = {
  db: ReturnType<typeof openDatabase>; runEpoch: string; events: GatewayEvents; permissions: PermissionCoordinator; vault: VaultStore
  port?: number; toolBudget?: number; idleMs?: number; permissionLifetimeMs?: number; routinePermissionLifetimeMs?: number; outbound?: OutboundHttp; restoredBackup?: string
}

export type WorkerBrokerAccess = readonly { accountId: string; grantedTools: readonly string[] }[]

const accountInput = z.strictObject({
  id: vaultIdentifier, connectionId: vaultIdentifier, label: z.string().min(1).max(160).regex(/^[^\u0000-\u001f\u007f]+$/u),
  endpoint: z.string().max(2048),
})
const options = [
  { optionId: 'allow_once', kind: 'allow_once' },
  { optionId: 'reject_once', kind: 'reject_once' },
] as const
const protocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26']
const result = (text: string) => ({ content: [{ type: 'text', text }], isError: text !== 'broker_succeeded' })

export async function createMcpBroker(ctx: BrokerOptions) {
  const { db, events, permissions, vault } = ctx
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
    if ('recall' in binding) return recallEnabled(db, task) && binding.sessionId === task.sessionId
      && binding.watermarkSeq === task.inputWatermarkSeq
    if ('tools' in binding) return task.source === 'worker'
    if ('acquire' in binding) return task.source === 'worker'
    const account = getBrokerAccount(db, binding.connectedAccountId)
    return account?.status === 'connected' && account.connection_id === binding.connectionId
      && account.credential_version === binding.credentialVersion
  }, ctx.idleMs)

  function mustBeLive(grant: BrokerGrant) {
    if (!grants.valid(grant) || !('connectedAccountId' in grant.binding)) throw new BrokerError(401, 'broker_grant_invalid')
    const account = getBrokerAccount(db, grant.binding.connectedAccountId)
    if (!account) throw new BrokerError(401, 'broker_grant_invalid')
    return { account, binding: grant.binding }
  }

  function requireVault() {
    try {
      vault.assertReady()
    } catch (error) {
      if (error instanceof VaultError) throw new BrokerError(error.status, error.code)
      throw error
    }
  }

  const calls = new WeakMap<BrokerGrant, number>()
  async function invoke(grant: BrokerGrant, params: unknown) {
    const { account, binding } = mustBeLive(grant)
    requireVault()
    const call = freezeCall(params)
    const { task, signal } = grant
    const tool = binding.grantedTools.includes(call.name) && catalog.get(account.id)?.get(call.name)
    if (!tool) throw new BrokerError(403, 'broker_tool_denied')
    if (call.keys.some((key) => !Object.hasOwn(tool.inputSchema.properties ?? {}, key))) {
      throw new BrokerError(400, 'broker_params_invalid')
    }
    const active = calls.get(grant) ?? 0
    if (active >= 8) throw new BrokerError(429, 'broker_call_limit')
    calls.set(grant, active + 1)
    try {
      return await runTool(grant, account, tool, call, task, signal)
    } finally {
      calls.set(grant, (calls.get(grant) ?? 1) - 1)
    }
  }

  async function runTool(grant: BrokerGrant, account: NonNullable<ReturnType<typeof getBrokerAccount>>, tool: RegisteredTool,
    call: ReturnType<typeof freezeCall>, task: TurnV2, signal: AbortSignal) {
    const toolCallId = randomUUID()
    const parameters: unknown = JSON.parse(call.canonical)
    const { host } = new URL(account.endpoint)
    const connector = connectors.get(account.id)
    const prepared = connector?.prepare?.(tool.name, parameters)
    const paramsHash = hash(call.canonical)
    const fieldNames = call.keys.sort().join(', ') || '无'
    const target = prepared ? withRedactor(vault, (redact) => redact(
      `${account.label} · ${prepared.destination} · ${prepared.request} · 参数 SHA-256 ${paramsHash} · 字段 ${fieldNames} · 凭据 v${prepared.credentialVersion}`)) : `${account.label} [${connector?.targetAccountId ?? account.id}] · ${host} · v${account.credential_version} · ${tool.action}`
    const destination = prepared ? prepared.destination : host
    const operation = prepared ? `${tool.action}（${prepared.request}）` : tool.action
    const targetSummary = withRedactor(vault, (redact) => redact([
      `目标服务：${account.label}（${destination}）`,
      `操作内容：${operation}`,
      `涉及字段：${fieldNames}`,
      '确认原因：该操作将向外部服务写入或修改数据，需要你确认后再执行。',
    ].join('\n')))
    const entry = {
      turnId: task.id, generation: task.generation, accountId: account.id, tool: tool.name, paramsHash,
      credentialVersion: account.credential_version, grantId: grant.id,
    } satisfies BrokerApproval
    const write = tool.access !== 'read'
    if (write) {
      if (hasBrokerApproval(db, entry)) throw new BrokerError(409, 'broker_operation_already_requested')
      const decision = await permissions.request(projectTurnV1(task), toolCallId, {
        action: tool.action, targetSummary,
        options: [...options],
      }, signal, grant.progress, {
        lifetimeMs: task.source === 'routine'
          ? routinePermissionLifetime(ctx.routinePermissionLifetimeMs) : ctx.permissionLifetimeMs ?? 15 * 60_000,
        extend: (id) => createBrokerApproval(db, id, entry),
      })
      mustBeLive(grant)
      if (decision.outcome !== 'selected' || decision.optionId !== 'allow_once') throw new BrokerError(403, 'broker_approval_denied')
    }

    let dispatched = false
    let blocked: BrokerError | undefined
    function beforeSend(isToolCall: boolean) {
      try {
        mustBeLive(grant)
        if (hash(canonicalJson(parameters)) !== entry.paramsHash) throw new BrokerError(409, 'broker_params_changed')
        const headers = prepared ? prepared.credentials() : connector?.execute ? connector.credentials?.() : vault.use({
          recordId: account.record_id, kind: 'broker_credential', bindingHash: account.binding_hash,
        }, account.record_version, (secret) => {
          const token = secret.toString('utf8')
          if (!/^[\x21-\x7e]{1,8192}$/u.test(token)) throw new BrokerError(503, 'broker_credential_invalid')
          return { authorization: 'Bearer ' + token }
        })
        if (write && isToolCall) {
          const receipt = consumeBrokerApproval(db, entry, task, toolCallId, target)
          if (!receipt) throw new BrokerError(409, 'broker_approval_conflict')
          dispatched = true
          events.persistent({ type: 'receipt.updated', sessionId: task.sessionId, receipt })
        }
        if (isToolCall) {
          noteUse(account.id, tool.name)
          grant.onExternalCall()
        }
        return headers
      } catch (error) {
        blocked = error instanceof BrokerError ? error
          : error instanceof VaultError ? new BrokerError(error.status, error.code) : new BrokerError(500, 'broker_dispatch_failed')
        throw blocked
      }
    }
    try {
      const execution: { ok: boolean; data?: unknown; error?: string } = prepared ? await prepared.execute(signal, beforeSend)
        : connector?.execute ? await connector.execute(tool.name, parameters, signal, beforeSend) : {
          ok: await runLegacy(account.endpoint, tool, toolCallId, parameters, call.canonical, signal, beforeSend),
        }
      const outcome = execution.ok ? 'broker_succeeded' : formatBrokerFailure(vault, execution.error)
      if (dispatched && signal.aborted) return result('interrupted_unknown')
      if (dispatched) {
        const receipt = recordOperation(db, task, toolCallId, target, execution.ok ? 'succeeded' : 'failed', Date.now())
        if (receipt) events.persistent({ type: 'receipt.updated', sessionId: task.sessionId, receipt })
      }
      mustBeLive(grant)
      if (!execution.ok || !connector) return result(outcome)
      const projected = withRedactor(vault, (redact) => prepared ? projectDottedFields(prepared.outputFields, execution.data, redact)
        : projectJson(execution.data, redact))
      const text = JSON.stringify(projected)
      const structuredContent = projected && typeof projected === 'object' && !Array.isArray(projected) ? projected : undefined
      return { content: [{ type: 'text', text }], structuredContent, isError: false }
    } catch {
      if (dispatched) return result('interrupted_unknown')
      if (blocked) throw blocked
      mustBeLive(grant)
      if (connector) return result('broker_upstream_failed')
      throw new BrokerError(502, 'broker_upstream_unavailable')
    }
  }

  async function runLegacy(endpoint: string, tool: RegisteredTool, id: string, parameters: unknown,
    canonical: string, signal: AbortSignal, beforeSend: (call: boolean) => Readonly<Record<string, string>> | undefined) {
    const body = tool.transport === 'json' ? canonical : JSON.stringify({
      jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool.name, arguments: parameters },
    })
    const response = await outbound(endpoint, { method: 'POST', signal, body,
      headers: { 'content-type': 'application/json', accept: 'application/json' }, beforeSend: () => beforeSend(true),
    })
    return projectResult(tool.transport, response.status, response.body) === 'broker_succeeded'
  }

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
    if ('recall' in grant.binding) return dispatchRecall(db, vault, grant.binding, message)
    if ('tools' in grant.binding) return dispatchWorkbench(grant, grant.binding, message, grants.valid, permissions)
    if ('acquire' in grant.binding) return dispatchDesktop(grant, grant.binding, message, grants.valid, db, vault)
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
  const listener = await listenBroker(ctx.port ?? 0, grants.authenticate, dispatch)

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

  return {
    url: listener.url,
    setWorkbenchTools(tools: WorkbenchTools) { workbenchTools = tools },
    workbenchDefinitions(task: TurnV2) {
      return task.source === 'worker' && workbenchTools ? [...workbenchTools.values()].map(({ definition }) => definition) : []
    },
    mountWorkbench(task: TurnV2, progress: TurnProgress, signal: AbortSignal, index: number, onExternalCall: () => void, names: ReadonlySet<string>) {
      if (!workbenchTools || task.source !== 'worker') return
      const grant = grants.issue({
        turnId: task.id, runEpoch: task.runEpoch, executionGeneration: task.generation, tools: new Map([...workbenchTools].filter(([name]) => names.has(name))),
      }, task, progress, signal, onExternalCall)
      const server = { type: 'http', name: brokerServerName(index), url: listener.url,
        headers: [{ name: 'Authorization', value: 'Bearer ' + grant.token }],
      } satisfies McpServer
      return { server, revoke: grant.revoke }
    },
    recallDefinition,
    recallEnabled(task: TurnV2) { return recallEnabled(db, task) },
    mountRecall(task: TurnV2, progress: TurnProgress, signal: AbortSignal, index: number) {
      return mountRecall(db, grants, listener.url, task, progress, signal, index)
    },
    readRecall(boundary: RecallBoundary, input: unknown) { return readRecall(db, vault, boundary, input) },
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
    pickTools(requested: WorkerBrokerAccess, extraServers: readonly (readonly McpToolDefinition[])[],
      message: string, signal: AbortSignal, selectWithModel?: SelectToolsWithModel) {
      return pickBrokerTools(resolveAccounts(requested), extraServers, message, toolBudget, signal, selectWithModel)
    },
    mount(task: TurnV2, requested: WorkerBrokerAccess, progress: TurnProgress, parent: AbortSignal, extraServers: readonly (readonly McpToolDefinition[])[] = [],
      onExternalCall?: () => void, message = '', preferredTools?: ReadonlySet<string>) {
      const accounts = resolveAccounts(requested)
      const { selected, extraTools, budget, omittedCount, omittedToolkits } = selectBrokerTools(accounts, extraServers, message, toolBudget,
        (id, name) => recent.get(id)?.get(name) ?? 0, preferredTools)
      const lifetime = new AbortController()
      const signal = AbortSignal.any([parent, lifetime.signal])
      const servers: McpServer[] = []
      const connectorTools: string[][] = []
      try {
        for (const { account, grantedTools } of accounts) {
          const names = selected.get(account.id)
          if (!names) continue
          const available = grantedTools.filter((name) => names.has(name))
          const { token } = grants.issue({
            runEpoch: task.runEpoch, turnId: task.id, executionGeneration: task.generation, connectionId: account.connection_id,
            connectedAccountId: account.id, credentialVersion: account.credential_version, grantedTools: available,
          }, task, progress, signal, onExternalCall)
          servers.push({ type: 'http', name: brokerServerName(servers.length), url: listener.url,
            headers: [{ name: 'Authorization', value: 'Bearer ' + token }] })
          connectorTools.push(available)
        }
      } catch (error) {
        lifetime.abort()
        throw error
      }
      return { servers, connectorTools, extraTools, budget, omittedCount, omittedToolkits, revoke: () => lifetime.abort() }
    },
    mountDesktop(task: TurnV2, desktop: DesktopMount, progress: TurnProgress, parent: AbortSignal, existingCount: number, onExternalCall?: () => void) {
      return mountDesktop(grants, listener.url, task, desktop, progress, parent, existingCount, onExternalCall)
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
