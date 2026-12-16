import { randomUUID } from 'node:crypto'
import { recordOperation } from '../db/steering.ts'
import type { GatewayEvents } from './gateway-events.ts'
import type { McpServer } from '@agentclientprotocol/sdk'
import type { DesktopTransport, TurnV2 } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import type { PendingDesktopTakeover } from '../db/desktop-takeover.ts'
import { taskChainId } from '../db/task-chains.ts'
import { findTaskThread } from '../db/task-threads.ts'
import { nextDesktopGrantGen } from '../db/runtime-state.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { VaultError } from '../security/vault-store.ts'
import type { BrokerGrant, DesktopBinding, createBrokerGrants } from './broker-grants.ts'
import { takeoverRequestInput, type DesktopToolManifest } from './broker-desktop-manifest.ts'
import { BrokerError } from './broker-http.ts'
import type { BrokerRpc } from './broker-http.ts'
import { freezeCall } from './broker-tools.ts'
import { DesktopMcpRpcError } from './desktop-mcp-bridge.ts'
import type { DesktopLease } from './desktop-lease.ts'
import type { DesktopMcpBridge } from './desktop-mcp-bridge.ts'
import type { TurnProgress } from './turn-progress.ts'
import { fillVaultBrowser, listVaultLogins, scrubDesktopReply } from './vault-browser-fill.ts'

export type DesktopMount = {
  bridge: DesktopMcpBridge
  lease: DesktopLease
  tools: DesktopToolManifest
  onTakeoverRequested?: (req: PendingDesktopTakeover) => void
  onTakeoverCleared?: () => void
}

function desktopScopeId(db: ReturnType<typeof openDatabase>, task: TurnV2) {
  const thread = findTaskThread(db, task.sessionId)
  const chain = !thread && taskChainId(db, task.id)
  return thread ? 'thread:' + task.sessionId : chain ? 'chain:' + chain : 'turn:' + task.id
}

function desktopScope(db: ReturnType<typeof openDatabase>, task: TurnV2) {
  const scopeId = desktopScopeId(db, task)
  const rawLabel = findTaskThread(db, task.sessionId)?.title?.trim()
    || task.title?.trim()
    || ('任务 ' + task.id.slice(0, 6))
  const label = rawLabel.split('\n')[0]?.trim().slice(0, 64) || ('任务 ' + task.id.slice(0, 6))
  return { scopeId, label, ownerId: scopeId, grantGen: nextDesktopGrantGen(db, scopeId) }
}

export function mountDesktop(db: ReturnType<typeof openDatabase>, grants: ReturnType<typeof createBrokerGrants>, url: string, task: TurnV2,
  { bridge, lease: desktop, tools, onTakeoverRequested, onTakeoverCleared }: DesktopMount, progress: TurnProgress, parent: AbortSignal, _existingCount: number,
  onExternalCall?: () => void) {
  const control = desktop.control
  const scope = control && desktopScope(db, task)
  const takeoverScopeId = scope?.scopeId ?? desktopScopeId(db, task)
  let activationAttempted = false
  let session: ReturnType<DesktopMcpBridge['openSession']> | undefined
  let release: (() => void) | undefined
  let closing: Promise<boolean> | undefined
  function close() {
    closing ??= (async () => {
      const draining = grant.drain()
      let ok = true
      try {
        const opened = session ? await session.catch(() => undefined) : undefined
        if (opened) await opened.close()
      } catch {
        ok = false
      }
      try {
        if (activationAttempted && control && scope) {
          await control.revokeScope({ scopeId: scope.scopeId, grantGen: scope.grantGen, closeWindows: false })
        }
      } catch {
        ok = false
      }
      const drained = await draining
      if (drained && ok) {
        release?.()
      } else if (ok) {
        void grant.settled().finally(() => { release?.() })
      }
      return ok && drained
    })()
    return closing
  }
  const grant = grants.issue({
    turnId: task.id, runEpoch: task.runEpoch, executionGeneration: task.generation,
    desktopTools: structuredClone(tools), scopeId: scope?.scopeId, takeoverScopeId, grantGen: scope?.grantGen,
    transport: desktop.transport, strictVaultTransaction: desktop.transport === 'screencast', control,
    onTakeoverRequested,
    onTakeoverCleared,
    acquire() {
      if (release) return desktop.manualControl(scope?.scopeId) ? 'manual' : 'acquired'
      const lease = desktop.acquireAgent(task.id, scope?.scopeId)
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
  grant.signal.addEventListener('abort', () => {
    void close().then((ok) => {
      if (!ok) process.stderr.write('桌面授权回收失败\n')
    }, () => process.stderr.write('桌面授权回收失败\n'))
  }, { once: true })
  const server = {
    type: 'http', name: 'hachimi_desktop', url,
    headers: [{ name: 'Authorization', value: 'Bearer ' + grant.token }],
  } satisfies McpServer
  return { server, async revoke() {
    grant.revoke()
    const [closed, drained] = await Promise.all([
      close().then((ok) => ok, () => false),
      grant.drain(),
    ])
    return closed && drained
  } }
}

function blockedByLease(lease: 'manual' | 'busy', transport?: DesktopTransport) {
  const surface = transport === 'screencast' ? '内置浏览器' : '云电脑'
  const text = lease === 'manual'
    ? `用户正在手动控制${surface}。请等待用户交还控制后再使用浏览器。`
    : `另一项任务正在使用${surface}。请稍后再使用浏览器。`
  return { content: [{ type: 'text', text }], isError: true }
}

const active = new WeakSet<BrokerGrant>()
const takeoverClearingTools = new Set([
  'browser_navigate',
  'browser_navigate_back',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_press_key',
  'browser_select_option',
  'browser_fill_vault_login',
  'browser_fill_vault_totp',
])

function windowNotAliveResult() {
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        ok: false,
        error: 'desktop_window_not_alive',
        message: '当前任务尚无存活的浏览器窗口，请先打开网页后再请求人工接管。',
      }),
    }],
    isError: true,
  }
}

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
    if (lease !== 'acquired') return blockedByLease(lease, binding.transport)
    const session = await binding.session(grant.signal)
    check()
    grant.progress.observe(binding.transport === 'screencast' ? '正在操作内置浏览器…' : '正在操作云电脑浏览器…')
    grant.onExternalCall()
    if (call.name === 'browser_fill_vault_login' || call.name === 'browser_fill_vault_totp') {
      const result = await fillVaultBrowser(db, vault, session, call.name, args, grant.signal, check, binding, () => {
        const receipt = recordOperation(db, grant.task, randomUUID(), '保险库登录提交', 'dispatched_unknown', Date.now(), { allowCancelling: true })
        if (receipt) events.persistent({ type: 'receipt.updated', sessionId: grant.task.sessionId, receipt })
      })
      if (!(result as { isError?: boolean } | null)?.isError) binding.onTakeoverCleared?.()
      return result
    }
    if (call.name === 'browser_request_human_takeover') {
      const parsed = takeoverRequestInput.safeParse(args)
      if (!parsed.success) throw new BrokerError(400, 'broker_params_invalid')
      let scopeId: string
      let daemonInstanceId: string
      let browserEpoch: number
      let scopeIncarnation: number
      if (binding.control) {
        if (!binding.scopeId) throw new BrokerError(403, 'broker_tool_denied')
        const status = await binding.control.getStatus(grant.signal)
        check()
        const view = status.views.find((candidate) => candidate.scopeId === binding.scopeId)
        if (!status.cdpConnected || status.daemonFence === 'cdp_suspended' || !view || !view.windowAlive) {
          return windowNotAliveResult()
        }
        scopeId = binding.scopeId
        daemonInstanceId = status.daemonInstanceId ?? 'local'
        browserEpoch = status.browserEpoch
        scopeIncarnation = view.incarnation
        if (typeof binding.control.verifyTakeoverState === 'function' && binding.grantGen !== undefined) {
          const verified = await binding.control.verifyTakeoverState(
            { scopeId: binding.scopeId, grantGen: binding.grantGen },
            grant.signal,
          )
          check()
          if (!verified.alive) return windowNotAliveResult()
          if (verified.changed) {
            binding.onTakeoverCleared?.()
            return scrubDesktopReply(vault, {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  accepted: false,
                  pageChanged: true,
                  scopeId,
                  url: verified.url,
                  title: verified.title,
                  message: '页面在你上次查看后已发生变化（可能已完成加载或自动跳转），暂未登记人工接管。请先检查以下最新页面快照并继续完成任务；仅当最新页面仍需用户亲自操作时，再重新调用 browser_request_human_takeover。',
                  snapshot: verified.snapshot,
                }),
              }],
              isError: false,
            })
          }
        }
      } else {
        scopeId = binding.takeoverScopeId ?? ('turn:' + binding.turnId)
        daemonInstanceId = 'local'
        browserEpoch = 1
        scopeIncarnation = 0
      }
      const trimmedSummary = parsed.data.summary?.trim() || null
      const summary = trimmedSummary === null ? null : String(scrubDesktopReply(vault, trimmedSummary)).slice(0, 200)
      binding.onTakeoverRequested?.({
        scopeId,
        reason: parsed.data.reason,
        summary,
        daemonInstanceId,
        browserEpoch,
        scopeIncarnation,
      })
      const surfaceEn = binding.transport === 'screencast' ? 'Built-in Browser' : 'Cloud Desktop'
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            accepted: true,
            scopeId,
            reason: parsed.data.reason,
            message: `Human takeover wait registered. Briefly notify the user what action is needed in ${surfaceEn} and end your turn cleanly.`,
          }),
        }],
        isError: false,
      }
    }
    const result = await session.callTool(call.name, args, grant.signal)
    check()
    const scrubbed = scrubDesktopReply(vault, result)
    if (takeoverClearingTools.has(call.name) && !(result as { isError?: boolean } | null)?.isError) {
      binding.onTakeoverCleared?.()
    }
    return scrubbed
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
