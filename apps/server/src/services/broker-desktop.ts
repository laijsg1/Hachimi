import { randomUUID } from 'node:crypto'
import { recordOperation } from '../db/steering.ts'
import type { GatewayEvents } from './gateway-events.ts'
import type { McpServer } from '@agentclientprotocol/sdk'
import type { TurnV2 } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { taskChainId } from '../db/task-chains.ts'
import { findTaskThread } from '../db/task-threads.ts'
import { nextDesktopGrantGen } from '../db/runtime-state.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { VaultError } from '../security/vault-store.ts'
import type { BrokerGrant, DesktopBinding, createBrokerGrants } from './broker-grants.ts'
import type { DesktopToolManifest } from './broker-desktop-manifest.ts'
import { BrokerError } from './broker-http.ts'
import type { BrokerRpc } from './broker-http.ts'
import { freezeCall } from './broker-tools.ts'
import { DesktopMcpRpcError } from './desktop-mcp-bridge.ts'
import type { DesktopLease } from './desktop-lease.ts'
import type { DesktopMcpBridge } from './desktop-mcp-bridge.ts'
import type { TurnProgress } from './turn-progress.ts'
import { fillVaultBrowser, listVaultLogins, scrubDesktopReply } from './vault-browser-fill.ts'

export type DesktopMount = { bridge: DesktopMcpBridge; lease: DesktopLease; tools: DesktopToolManifest }

function desktopScope(db: ReturnType<typeof openDatabase>, task: TurnV2) {
  const thread = findTaskThread(db, task.sessionId)
  const chain = !thread && taskChainId(db, task.id)
  const scopeId = thread ? 'thread:' + task.sessionId : chain ? 'chain:' + chain : 'turn:' + task.id
  const prompt = thread?.title ?? db.prepare('SELECT instruction FROM turn_inputs WHERE turn_id = ?').get(task.id)?.instruction
  const label = (typeof prompt === 'string' && prompt.trim().split('\n')[0]?.slice(0, 64)) || '任务 ' + task.id.slice(0, 6)
  return { scopeId, label, ownerId: scopeId, grantGen: nextDesktopGrantGen(db, scopeId) }
}

export function mountDesktop(db: ReturnType<typeof openDatabase>, grants: ReturnType<typeof createBrokerGrants>, url: string, task: TurnV2,
  { bridge, lease: desktop, tools }: DesktopMount, progress: TurnProgress, parent: AbortSignal, _existingCount: number,
  onExternalCall?: () => void) {
  const control = desktop.control
  const scope = control && desktopScope(db, task)
  let activationAttempted = false
  let session: ReturnType<DesktopMcpBridge['openSession']> | undefined
  let release: (() => void) | undefined
  let closing: Promise<void> | undefined
  function close() {
    closing ??= (session?.then((opened) => opened.close(), () => undefined) ?? Promise.resolve())
      .finally(async () => {
        try {
          if (activationAttempted && control && scope) await control.revokeScope({ scopeId: scope.scopeId, grantGen: scope.grantGen, closeWindows: false })
        } finally { release?.() }
      })
    return closing
  }
  const grant = grants.issue({
    turnId: task.id, runEpoch: task.runEpoch, executionGeneration: task.generation,
    desktopTools: structuredClone(tools), scopeId: scope?.scopeId, grantGen: scope?.grantGen, control,
    acquire() {
      if (release) return desktop.manualControl() ? 'manual' : 'acquired'
      const lease = desktop.acquireAgent(task.id)
      if (lease.status === 'acquired') release = lease.release
      return lease.status
    },
    session(signal) {
      signal.throwIfAborted()
      session ??= (async () => {
        if (control && scope) {
          activationAttempted = true
          await control.activateScope(scope, signal)
          signal.throwIfAborted()
        }
        return bridge.openSession(signal, scope && { scopeId: scope.scopeId, grantGen: scope.grantGen })
      })().catch((error: unknown) => {
        session = undefined
        throw error
      })
      return session
    },
  }, task, progress, parent, onExternalCall)
  grant.signal.addEventListener('abort', () => { void close().catch(() => process.stderr.write('桌面授权回收失败\n')) }, { once: true })
  const server = {
    type: 'http', name: 'hachimi_desktop', url,
    headers: [{ name: 'Authorization', value: 'Bearer ' + grant.token }],
  } satisfies McpServer
  return { server, async revoke() {
    grant.revoke()
    await Promise.all([close(), grant.drain()])
  } }
}

function blockedByLease(lease: 'manual' | 'busy') {
  const text = lease === 'manual' ? '用户正在手动控制云电脑。请等待用户交还控制后再使用浏览器。'
    : '另一项任务正在使用云电脑。请稍后再使用浏览器。'
  return { content: [{ type: 'text', text }], isError: true }
}

const active = new WeakSet<BrokerGrant>()

export async function dispatchDesktop(grant: BrokerGrant, binding: DesktopBinding, { method, params }: BrokerRpc,
  valid: (grant: BrokerGrant) => boolean, db: ReturnType<typeof openDatabase>, vault: VaultStore, events: GatewayEvents) {
  const check = () => {
    if (!valid(grant)) throw new BrokerError(401, 'broker_grant_invalid')
  }
  check()
  if (method === 'tools/list') return { tools: binding.desktopTools }
  if (method !== 'tools/call') throw new BrokerError(400, 'broker_method_unknown')
  const call = freezeCall(params)
  if (!binding.desktopTools.some(({ name }) => name === call.name)) throw new BrokerError(403, 'broker_tool_denied')
  if (active.has(grant)) throw new BrokerError(429, 'broker_call_limit')
  active.add(grant)
  try {
    const args = JSON.parse(call.canonical)
    if (call.name === 'list_vault_logins') return listVaultLogins(db, vault, args)
    const lease = binding.acquire()
    if (lease !== 'acquired') return blockedByLease(lease)
    const session = await binding.session(grant.signal)
    check()
    grant.progress.observe('正在操作云电脑浏览器…')
    grant.onExternalCall()
    if (call.name === 'browser_fill_vault_login' || call.name === 'browser_fill_vault_totp') {
      return await fillVaultBrowser(db, vault, session, call.name, args, grant.signal, check, binding, () => {
        const receipt = recordOperation(db, grant.task, randomUUID(), '保险库登录提交', 'dispatched_unknown', Date.now(), { allowCancelling: true })
        if (receipt) events.persistent({ type: 'receipt.updated', sessionId: grant.task.sessionId, receipt })
      })
    }
    const result = await session.callTool(call.name, args, grant.signal)
    check()
    return scrubDesktopReply(vault, result)
  } catch (error) {
    check()
    if (error instanceof VaultError) throw new BrokerError(error.status, error.code)
    if (error instanceof BrokerError) throw error
    if (error instanceof DesktopMcpRpcError) {
      const { code, message, ...data } = error.rpc
      throw new DesktopMcpRpcError({ ...Object(scrubDesktopReply(vault, data)), code, message: String(scrubDesktopReply(vault, message)) })
    }
    throw new BrokerError(error instanceof Error && error.name === 'TimeoutError' ? 504 : 502, 'desktop_mcp_upstream_unavailable')
  } finally {
    active.delete(grant)
  }
}
