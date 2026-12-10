import { randomUUID } from 'node:crypto'
import { projectTurnV1 } from '@hachimi/protocol'
import type { TurnV2 } from '@hachimi/protocol'
import { consumeBrokerApproval, createBrokerApproval, getBrokerAccount, hasBrokerApproval } from '../db/broker.ts'
import type { BrokerApproval } from '../db/broker.ts'
import type { openDatabase } from '../db/database.ts'
import { recordOperation } from '../db/steering.ts'
import type { OutboundHttp } from '../security/outbound-http.ts'
import { VaultError } from '../security/vault-store.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { routinePermissionLifetime } from './background-approval.ts'
import type { BrokerGrant } from './broker-grants.ts'
import { BrokerError } from './broker-http.ts'
import { canonicalJson, freezeCall, hash, projectResult } from './broker-tools.ts'
import type { RegisteredTool } from './broker-tools.ts'
import { projectDottedFields, projectJson } from './broker-projection.ts'
import { withRedactor } from './connector-redaction.ts'
import type { ConnectorRuntime } from './connector-runtime.ts'
import type { GatewayEvents } from './gateway-events.ts'
import type { PermissionCoordinator } from './permission-coordinator.ts'
import { formatBrokerFailure } from './upstream-error.ts'

const options = [
  { optionId: 'allow_once', kind: 'allow_once' },
  { optionId: 'reject_once', kind: 'reject_once' },
] as const
const result = (text: string) => ({ content: [{ type: 'text', text }], isError: text !== 'broker_succeeded' })

export function brokerConnectorCall(ctx: {
  db: ReturnType<typeof openDatabase>; vault: VaultStore; permissions: PermissionCoordinator; events: GatewayEvents
  routinePermissionLifetimeMs?: number; permissionLifetimeMs?: number
}, outbound: OutboundHttp, valid: (grant: BrokerGrant) => boolean, connectors: ReadonlyMap<string, ConnectorRuntime>,
catalog: ReadonlyMap<string, ReadonlyMap<string, RegisteredTool>>) {
  const { db, vault, permissions, events } = ctx
  function mustBeLive(grant: BrokerGrant) {
    if (!valid(grant) || !('connectedAccountId' in grant.binding)) throw new BrokerError(401, 'broker_grant_invalid')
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
        if (write && isToolCall && !dispatched) {
          const receipt = consumeBrokerApproval(db, entry, task, toolCallId, target)
          if (!receipt) throw new BrokerError(409, 'broker_approval_conflict')
          dispatched = true
          events.persistent({ type: 'receipt.updated', sessionId: task.sessionId, receipt })
        }
        if (isToolCall) grant.onExternalCall()
        return headers
      } catch (error) {
        blocked = error instanceof BrokerError ? error
          : error instanceof VaultError ? new BrokerError(error.status, error.code) : new BrokerError(500, 'broker_dispatch_failed')
        throw blocked
      }
    }
    try {
      const execution: { ok: boolean; data?: unknown; error?: string; rejectedBeforeExecution?: boolean } = prepared ? await prepared.execute(signal, beforeSend)
        : connector?.execute ? await connector.execute(tool.name, parameters, signal, beforeSend) : {
          ok: await runLegacy(account.endpoint, tool, toolCallId, parameters, call.canonical, signal, beforeSend),
        }
      const outcome = execution.ok ? 'broker_succeeded' : formatBrokerFailure(vault, execution.error)
      if (!execution.ok && execution.rejectedBeforeExecution === true) {
        if (dispatched) {
          const receipt = recordOperation(db, task, toolCallId, target, 'failed', Date.now())
          if (receipt) events.persistent({ type: 'receipt.updated', sessionId: task.sessionId, receipt })
        }
        return result(outcome)
      }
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
    } catch (error) {
      if (error instanceof BrokerError && error.code === 'apps_mcp_auth_required') {
        if (dispatched) {
          const receipt = recordOperation(db, task, toolCallId, target, 'failed', Date.now())
          if (receipt) events.persistent({ type: 'receipt.updated', sessionId: task.sessionId, receipt })
        }
        return result('apps_mcp_auth_required')
      }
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

  return { invoke, requireVault }
}
