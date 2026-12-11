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
import type { BrokerGrant, ConnectorToolGrantEntry, createBrokerGrants } from './broker-grants.ts'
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

const sensitiveKeyPattern = /token|secret|password|passwd|api[_-]?key|authorization|cookie|credential|private[_-]?key/iu
const priorityPreviewFields = [
  'recipient_email', 'to', 'cc', 'bcc', 'recipient', 'channel',
  'owner', 'repo', 'repository', 'title', 'subject', 'summary',
  'name', 'path', 'file_name', 'body', 'content', 'text', 'message', 'description',
] as const
const priorityPreviewIndex = new Map<string, number>(priorityPreviewFields.map((name, index) => [name, index]))
const longPreviewFields = new Set(['body', 'content', 'text', 'message'])
const maxPreviewFields = 8
const maxPreviewTotalCodePoints = 900

class ToolRevokedDuringCallError extends Error {}

function isLoopbackHostname(rawHost: string) {
  let hostname = rawHost.trim().toLowerCase()
  if (hostname.startsWith('[')) {
    const close = hostname.indexOf(']')
    hostname = close !== -1 ? hostname.slice(1, close) : hostname
  } else {
    const colon = hostname.indexOf(':')
    if (colon !== -1 && hostname.indexOf(':', colon + 1) === -1) {
      hostname = hostname.slice(0, colon)
    }
  }
  hostname = hostname.replace(/\.+$/u, '')
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true
  if (hostname === '::1' || hostname === '0:0:0:0:0:0:0:1' || hostname === '::ffff:127.0.0.1') return true
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(hostname)) {
    return hostname.split('.').every((part) => Number(part) >= 0 && Number(part) <= 255)
  }
  return false
}

function sanitizePreviewText(value: string) {
  return value
    .replace(/[\u0000-\u001f\u007f\u2028\u2029\u202A-\u202E\u2066-\u2069\u200E\u200F]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

function truncateCodePoints(value: string, maxCodePoints: number) {
  const points = [...value]
  if (points.length <= maxCodePoints) return value
  return points.slice(0, maxCodePoints).join('') + '…'
}

function redactPreviewValue(value: unknown, redact: (text: string) => string, depth = 0): unknown {
  if (depth > 16) return '[…]'
  if (typeof value === 'string') return redact(value)
  if (typeof value === 'number' || typeof value === 'boolean') {
    const str = String(value)
    return redact(str) !== str ? '[已隐藏]' : value
  }
  if (value === null || value === undefined) return value
  if (Array.isArray(value)) {
    const capped = value.slice(0, 20).map((item) => redactPreviewValue(item, redact, depth + 1))
    if (value.length > 20) capped.push('…')
    return capped
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      const redactedKey = redact(key)
      if (redactedKey !== key || sensitiveKeyPattern.test(key) || sensitiveKeyPattern.test(redactedKey)) {
        out[key] = '[已隐藏]'
      } else {
        out[key] = redactPreviewValue(item, redact, depth + 1)
      }
    }
    return out
  }
  return '[已隐藏]'
}

function formatWriteParameterPreview(rawParameters: unknown, redact: (text: string) => string): string | undefined {
  if (!rawParameters || typeof rawParameters !== 'object' || Array.isArray(rawParameters)) return undefined
  const entries = Object.entries(rawParameters as Record<string, unknown>)
  if (!entries.length) return undefined

  // Step 1: Full recursive redaction on raw values & sensitive keys BEFORE truncation.
  const redactedObj = redactPreviewValue(rawParameters, redact) as Record<string, unknown>

  // Step 2 & 3: Priority sort, sanitize control/BiDi chars, and code-point truncate.
  const sortedEntries = Object.entries(redactedObj).sort(([a], [b]) => {
    const ia = priorityPreviewIndex.get(a.toLowerCase())
    const ib = priorityPreviewIndex.get(b.toLowerCase())
    if (ia !== undefined && ib !== undefined) return ia - ib
    if (ia !== undefined) return -1
    if (ib !== undefined) return 1
    return a < b ? -1 : a > b ? 1 : 0
  })

  const shown = sortedEntries.slice(0, maxPreviewFields)
  const parts = shown.map(([key, value]) => {
    const safeKey = sanitizePreviewText(redact(key)) || 'field'
    const rawStr = typeof value === 'string'
      ? value
      : value === null || typeof value === 'number' || typeof value === 'boolean'
        ? String(value)
        : JSON.stringify(value)
    const cleanVal = sanitizePreviewText(rawStr)
    const fieldLimit = longPreviewFields.has(key.toLowerCase()) ? 200 : 120
    return `${safeKey}: ${truncateCodePoints(cleanVal, fieldLimit)}`
  })
  if (sortedEntries.length > maxPreviewFields) {
    parts.push(`…及其他 ${sortedEntries.length - maxPreviewFields} 个字段`)
  }
  const body = parts.join('；')
  return body ? truncateCodePoints(body, maxPreviewTotalCodePoints) : undefined
}

type GrantsHandle = Pick<ReturnType<typeof createBrokerGrants>, 'valid' | 'connectorToolEntry' | 'registerPendingToolApproval'>
type AliasesMap = ReadonlyMap<string, { toExposed: ReadonlyMap<string, string>; toCanonical: ReadonlyMap<string, string> }>

export function brokerConnectorCall(ctx: {
  db: ReturnType<typeof openDatabase>; vault: VaultStore; permissions: PermissionCoordinator; events: GatewayEvents
  routinePermissionLifetimeMs?: number; permissionLifetimeMs?: number
}, outbound: OutboundHttp, grants: GrantsHandle, connectors: ReadonlyMap<string, ConnectorRuntime>,
catalog: ReadonlyMap<string, ReadonlyMap<string, RegisteredTool>>, aliasesByAccount?: AliasesMap) {
  const { db, vault, permissions, events } = ctx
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
    const { account } = mustBeLive(grant)
    requireVault()
    const call = freezeCall(params)
    const { task, signal } = grant
    const canonicalName = aliasesByAccount?.get(account.id)?.toCanonical.get(call.name) ?? call.name
    const entry = grants.connectorToolEntry(grant, canonicalName)
    const tool = entry ? catalog.get(account.id)?.get(canonicalName) : undefined
    if (!entry || !tool) return result('broker_tool_denied')
    if (call.keys.some((key) => !Object.hasOwn(tool.inputSchema.properties ?? {}, key))) {
      throw new BrokerError(400, 'broker_params_invalid')
    }
    const active = calls.get(grant) ?? 0
    if (active >= 8) throw new BrokerError(429, 'broker_call_limit')
    calls.set(grant, active + 1)
    try {
      return await runTool(grant, account, tool, entry, call, task, signal)
    } finally {
      calls.set(grant, (calls.get(grant) ?? 1) - 1)
    }
  }

  async function runTool(
    grant: BrokerGrant,
    account: NonNullable<ReturnType<typeof getBrokerAccount>>,
    tool: RegisteredTool,
    initialEntry: ConnectorToolGrantEntry,
    call: ReturnType<typeof freezeCall>,
    task: TurnV2,
    signal: AbortSignal,
  ) {
    const captured = {
      generation: initialEntry.generation,
      access: initialEntry.access,
      contractHash: initialEntry.contractHash,
    }
    function assertEntryLive() {
      mustBeLive(grant)
      const current = grants.connectorToolEntry(grant, tool.name)
      if (!current || current.generation !== captured.generation
        || current.access !== captured.access || current.contractHash !== captured.contractHash) {
        throw new ToolRevokedDuringCallError()
      }
    }

    const toolCallId = randomUUID()
    const parameters: unknown = JSON.parse(call.canonical)
    const { host } = new URL(account.endpoint)
    const connector = connectors.get(account.id)
    const prepared = connector?.prepare?.(tool.name, parameters)
    const paramsHash = hash(call.canonical)
    const safeFieldNames = withRedactor(vault, (redact) =>
      call.keys.map((key) => sanitizePreviewText(redact(key)) || 'field').sort().join(', ') || '无')
    const safeDestination = connector?.displayDestination !== undefined
      ? connector.displayDestination
      : (isLoopbackHostname(host) ? '' : host)
    const targetHostSegment = safeDestination ? ` · ${safeDestination}` : ''
    const target = prepared ? withRedactor(vault, (redact) => redact(
      `${account.label} · ${prepared.destination} · ${prepared.request} · 参数 SHA-256 ${paramsHash} · 字段 ${safeFieldNames} · 凭据 v${prepared.credentialVersion}`))
      : withRedactor(vault, (redact) => redact(
        `${account.label} [${connector?.targetAccountId ?? account.id}]${targetHostSegment} · v${account.credential_version} · ${tool.action}`))
    const destination = prepared ? prepared.destination : safeDestination
    const serviceHeader = destination ? `目标服务：${account.label}（${destination}）` : `目标服务：${account.label}`
    const operation = prepared ? `${tool.action}（${prepared.request}）` : tool.action
    const write = captured.access !== 'read'
    const targetSummary = withRedactor(vault, (redact) => {
      const preview = write ? formatWriteParameterPreview(parameters, redact) : undefined
      const lines = [
        serviceHeader,
        `操作内容：${operation}`,
        `涉及字段：${safeFieldNames}`,
        ...(preview ? [`参数预览：${preview}`] : []),
        '确认原因：该操作将向外部服务写入或修改数据，需要你确认后再执行。',
      ]
      return redact(lines.join('\n'))
    })
    const entry = {
      turnId: task.id, generation: task.generation, accountId: account.id, tool: tool.name, paramsHash,
      credentialVersion: account.credential_version, grantId: grant.id,
    } satisfies BrokerApproval

    let dispatched = false
    let blocked: BrokerError | undefined
    let resolvedVersion: string | undefined

    function beforeSend(isToolCall: boolean) {
      try {
        assertEntryLive()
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
        if (error instanceof ToolRevokedDuringCallError) throw error
        blocked = error instanceof BrokerError ? error
          : error instanceof VaultError ? new BrokerError(error.status, error.code) : new BrokerError(500, 'broker_dispatch_failed')
        throw blocked
      }
    }

    try {
      if (write) {
        if (hasBrokerApproval(db, entry)) throw new BrokerError(409, 'broker_operation_already_requested')
        if (connector?.preflight) {
          const preflight = await connector.preflight(tool.name, parameters, signal, () => beforeSend(false))
          if (!preflight.ok) return result(formatBrokerFailure(vault, preflight.error))
          resolvedVersion = preflight.resolvedVersion
          assertEntryLive()
          if (hasBrokerApproval(db, entry)) throw new BrokerError(409, 'broker_operation_already_requested')
        }
        const pendingApproval = grants.registerPendingToolApproval(grant, tool.name)
        if (!pendingApproval || pendingApproval.snapshot.generation !== captured.generation) {
          pendingApproval?.release()
          throw new ToolRevokedDuringCallError()
        }
        const approvalSignal = AbortSignal.any([signal, pendingApproval.signal])
        let decision
        try {
          decision = await permissions.request(projectTurnV1(task), toolCallId, {
            action: tool.action, targetSummary,
            options: [...options],
          }, approvalSignal, grant.progress, {
            lifetimeMs: task.source === 'routine'
              ? routinePermissionLifetime(ctx.routinePermissionLifetimeMs) : ctx.permissionLifetimeMs ?? 15 * 60_000,
            extend: (id) => createBrokerApproval(db, id, entry),
          })
        } catch (error) {
          if (pendingApproval.signal.aborted && !signal.aborted) {
            mustBeLive(grant)
            return result('broker_tool_denied')
          }
          throw error
        } finally {
          pendingApproval.release()
        }
        assertEntryLive()
        if (pendingApproval.signal.aborted) throw new ToolRevokedDuringCallError()
        if (decision.outcome !== 'selected' || decision.optionId !== 'allow_once') throw new BrokerError(403, 'broker_approval_denied')
      }

      const execution: { ok: boolean; data?: unknown; error?: string; rejectedBeforeExecution?: boolean } = prepared
        ? await prepared.execute(signal, beforeSend)
        : connector?.execute ? await connector.execute(tool.name, parameters, signal, beforeSend, resolvedVersion) : {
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
      assertEntryLive()
      if (!execution.ok || !connector) return result(outcome)
      const projected = withRedactor(vault, (redact) => prepared ? projectDottedFields(prepared.outputFields, execution.data, redact)
        : projectJson(execution.data, redact))
      const text = JSON.stringify(projected)
      const structuredContent = projected && typeof projected === 'object' && !Array.isArray(projected) ? projected : undefined
      return { content: [{ type: 'text', text }], structuredContent, isError: false }
    } catch (error) {
      if (error instanceof ToolRevokedDuringCallError) {
        mustBeLive(grant)
        return result('broker_tool_denied')
      }
      if (error instanceof BrokerError && error.code === 'apps_mcp_auth_required') {
        if (dispatched) {
          const receipt = recordOperation(db, task, toolCallId, target, 'failed', Date.now())
          if (receipt) events.persistent({ type: 'receipt.updated', sessionId: task.sessionId, receipt })
        }
        return result('apps_mcp_auth_required')
      }
      if (dispatched) return result('interrupted_unknown')
      if (blocked) throw blocked
      if (error instanceof BrokerError) {
        const rethrowBrokerError = error.status === 401
          || error.code === 'broker_approval_denied'
          || error.code === 'broker_operation_already_requested'
          || error.code === 'broker_params_changed'
          || error.code === 'broker_approval_conflict'
        if (rethrowBrokerError || !connector) throw error
        mustBeLive(grant)
        return result(formatBrokerFailure(vault, error.code))
      }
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
